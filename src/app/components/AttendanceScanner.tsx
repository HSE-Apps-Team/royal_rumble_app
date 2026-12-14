"use client";

// ID scanner popup for marking mentors present at an event.
// Ported from the Royal Roll Call attendance scanner. A scan sets the same
// present/absent flag (mentor_attendance_data.status) as the admin checkboxes.

import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import "bootstrap-icons/font/bootstrap-icons.css";
import "../css/attendanceScanner.css";
import {
  FACING_MODE_CHOICES,
  listCameras,
  startBarcodeCamera,
  type BarcodeCamera,
  type CameraChoice,
  type CameraOption,
} from "@/lib/barcodeCamera";
import { normalizeId } from "@/lib/scannerIds";
import { playBeep, unlockAudio } from "@/lib/scanSound";
import { scanMentorAttendance, type ScanMissReason } from "@/actions/other";

// A card held in front of the camera gets read many times per second.
// Ignore repeat reads of the same ID inside this window.
const SAME_CARD_COOLDOWN_MS = 3000;

// Two matching Code 39 reads must land within this window to count.
const CODE_39_CONFIRM_WINDOW_MS = 2500;

const RECENT_COUNT = 8;

type Tone = "success" | "warning" | "info" | "danger";

type StatusMessage = { tone: Tone; icon: string; text: string; shownAt: number };

type RecentScan = { key: number; name: string; status: string; tone: Tone; icon: string; sub: string };

export type ScannerMentor = { mentor_id: number; fName: string; lName: string; status: boolean };

type AttendanceScannerProps = {
  eventId: number;
  eventName: string;
  /** Shown under the event name, e.g. its date(s). */
  eventSubtitle: string;
  /** Mentors on this event, for "checked in / total". */
  mentors: ScannerMentor[];
  /** Called after a scan marks a mentor present, so the page can update its table. */
  onCheckedIn: (mentorId: number) => void;
  onClose: () => void;
};

const MISS_TITLE: Record<ScanMissReason, string> = {
  notAnId: "Not A Student ID",
  notAMentor: "No Mentor Found",
  notAssigned: "Not On This Event",
  isAdmin: "This Is An Admin",
  isFreshman: "This Is A Freshman",
};

const MISS_STATUS: Record<ScanMissReason, string> = {
  notAnId: "is not a student ID",
  notAMentor: "is not a mentor",
  notAssigned: "is not assigned to this event",
  isAdmin: "is an admin, not a mentor",
  isFreshman: "is a freshman, not a mentor",
};

// Short label for the Recent Scans list.
const MISS_RECENT: Record<ScanMissReason, string> = {
  notAnId: "Not An ID",
  notAMentor: "Not Found",
  notAssigned: "Not On Event",
  isAdmin: "Admin",
  isFreshman: "Freshman",
};

function missBody(reason: ScanMissReason, eventName: string) {
  if (reason === "notAnId") {
    return "This barcode is not a student ID number. Scan the barcode on the front of the student ID card.";
  }
  if (reason === "notAMentor") {
    return "This ID does not match any mentor, admin or freshman. Check the card, or add the student on the Mentors page first.";
  }
  if (reason === "isAdmin") {
    return "This ID belongs to an admin, not a mentor, so it was not checked in. Only mentors are checked in to events.";
  }
  if (reason === "isFreshman") {
    return "This ID belongs to a freshman, not a mentor, so it was not checked in. Only mentors are checked in to events.";
  }
  return `This mentor is not assigned to ${eventName}. Events are assigned by mentor job, so check the event's job.`;
}

function describeCameraError(error: unknown) {
  const err = error as { name?: string; message?: string } | null;
  const errorText = String(err?.name || err?.message || error);
  if (!window.isSecureContext) {
    return "The camera only works over HTTPS. Open this page with https://.";
  }
  if (errorText.includes("NotAllowed") || errorText.includes("Permission")) {
    return "Camera permission was denied. Allow camera access in your browser settings, then press Start Camera again.";
  }
  if (errorText.includes("NotFound") || errorText.includes("Overconstrained")) {
    return "That camera was not found. Try picking a different camera.";
  }
  if (errorText.includes("NotReadable")) {
    return "The camera is being used by another app or tab. Close it and try again.";
  }
  return `Could not start the camera: ${errorText}`;
}

const nowLine = () => new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

export default function AttendanceScanner({
  eventId,
  eventName,
  eventSubtitle,
  mentors,
  onCheckedIn,
  onClose,
}: AttendanceScannerProps) {
  const [cameraChoice, setCameraChoice] = useState<CameraChoice>("environment");
  const [detectedCameras, setDetectedCameras] = useState<CameraOption[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [isStarting, setIsStarting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<StatusMessage | null>(null);
  const [flash, setFlash] = useState<{ tone: Tone; shownAt: number } | null>(null);
  const [recent, setRecent] = useState<RecentScan[]>([]);
  const [notFound, setNotFound] = useState<{ scannedId: string; reason: ScanMissReason; name?: string } | null>(null);
  const [isSecure, setIsSecure] = useState(true);

  const cameraRef = useRef<BarcodeCamera | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const okRef = useRef<HTMLButtonElement>(null);
  const lastScanRef = useRef({ id: "", time: 0 });
  const pendingCode39Ref = useRef({ id: "", time: 0 });
  // A scan waiting on the server or on the popup. Decoding stays paused until it is done.
  const busyRef = useRef(false);
  const recentKeyRef = useRef(0);
  const titleId = useId();
  const promptTitleId = useId();

  const total = mentors.length;
  const checkedIn = mentors.filter((m) => m.status).length;
  const popupOpen = notFound !== null;

  // window is only read after mount, so the first render matches the server
  useEffect(() => {
    setIsSecure(window.isSecureContext);
  }, []);

  const showStatus = (tone: Tone, icon: string, text: string) => {
    setStatusMessage({ tone, icon, text, shownAt: Date.now() });
  };

  const showFlash = (tone: Tone) => {
    setFlash({ tone, shownAt: Date.now() });
  };

  const addRecent = (scan: Omit<RecentScan, "key">) => {
    recentKeyRef.current++;
    setRecent((previous) => [{ ...scan, key: recentKeyRef.current }, ...previous].slice(0, RECENT_COUNT));
  };

  const resumeScanner = () => {
    busyRef.current = false;
    cameraRef.current?.setPaused(false);
  };

  // Code 39 has no built-in check digit, so a blurry frame can be misread.
  // Only accept a Code 39 read once two frames agree.
  const isConfirmedCode39Read = (scannedId: string, now: number) => {
    const pending = pendingCode39Ref.current;
    if (pending.id === scannedId && now - pending.time < CODE_39_CONFIRM_WINDOW_MS) {
      pendingCode39Ref.current = { id: "", time: 0 };
      return true;
    }
    pendingCode39Ref.current = { id: scannedId, time: now };
    return false;
  };

  // Called by the camera every time it reads a barcode.
  const handleScan = async (rawText: string, isCode39: boolean) => {
    const scannedId = normalizeId(rawText);
    if (scannedId === "" || busyRef.current || popupOpen) return;

    const now = Date.now();
    const lastScan = lastScanRef.current;
    if (lastScan.id === scannedId && now - lastScan.time < SAME_CARD_COOLDOWN_MS) return;
    if (isCode39 && !isConfirmedCode39Read(scannedId, now)) return;
    lastScanRef.current = { id: scannedId, time: now };

    // Pause decoding while the server saves the scan, so reads do not pile up
    busyRef.current = true;
    cameraRef.current?.setPaused(true);
    let waitsForPopup = false;

    try {
      const result = await scanMentorAttendance(eventId, scannedId);

      if (!result.success) {
        showStatus("danger", "x-circle-fill", result.error);
        showFlash("danger");
        playBeep(330, 0.25);
      } else if (result.kind === "miss") {
        // Decoding stays paused until the admin presses OK.
        waitsForPopup = true;
        setNotFound({ scannedId: result.scannedId, reason: result.reason, name: result.name });
        const who = result.name ? `${result.name} (ID ${result.scannedId})` : `ID ${result.scannedId}`;
        showStatus("danger", "x-circle-fill", `${who} ${MISS_STATUS[result.reason]}.`);
        showFlash("danger");
        playBeep(600, 0.1);
        addRecent({
          name: result.name ?? `ID ${result.scannedId}`,
          status: MISS_RECENT[result.reason],
          tone: "danger",
          icon: "x-circle-fill",
          sub: result.name ? `ID ${result.scannedId} · ${nowLine()}` : nowLine(),
        });
      } else {
        const name = `${result.mentor.fName} ${result.mentor.lName}`.trim() || `ID ${result.mentor.mentorId}`;
        if (result.kind === "alreadyCheckedIn") {
          showStatus("warning", "exclamation-triangle-fill", `Already checked in: ${name}`);
          showFlash("warning");
          playBeep(330, 0.25);
          addRecent({ name, status: "Already In", tone: "warning", icon: "exclamation-triangle-fill", sub: nowLine() });
        } else {
          showStatus("success", "check-circle-fill", `Checked in: ${name}`);
          showFlash("success");
          playBeep(880, 0.15);
          addRecent({ name, status: "Present", tone: "success", icon: "check-circle-fill", sub: nowLine() });
        }
        onCheckedIn(result.mentor.mentorId);
      }
    } catch {
      showStatus("danger", "x-circle-fill", "Could not check this card. Please try again.");
      showFlash("danger");
    } finally {
      if (!waitsForPopup) resumeScanner();
    }
  };

  // The camera callback is registered once, so point it at the latest handler.
  const handleScanRef = useRef(handleScan);
  useEffect(() => {
    handleScanRef.current = handleScan;
  });

  const closeNotFound = () => {
    lastScanRef.current = { id: notFound?.scannedId ?? "", time: Date.now() };
    setNotFound(null);
    resumeScanner();
    panelRef.current?.focus();
  };

  const stopScanner = () => {
    cameraRef.current?.stop();
    cameraRef.current = null;
    setIsScanning(false);
  };

  const startScanner = async (choice: CameraChoice = cameraChoice) => {
    unlockAudio(); // must happen during a tap for iPad Safari
    setIsStarting(true);
    setStatusMessage(null);
    stopScanner();

    try {
      cameraRef.current = await startBarcodeCamera({
        videoElement: videoRef.current!,
        cameraChoice: choice,
        onDecode: (text, isCode39) => handleScanRef.current(text, isCode39),
      });
      if (popupOpen || busyRef.current) cameraRef.current.setPaused(true);
      setIsScanning(true);
      showStatus("info", "camera-video-fill", "Camera on. Hold a student ID up to the camera.");
      // Camera names are only available after permission is granted.
      setDetectedCameras(await listCameras());
    } catch (error) {
      stopScanner();
      showStatus("danger", "x-circle-fill", describeCameraError(error));
    } finally {
      setIsStarting(false);
    }
  };

  const handleCameraChange = (e: ChangeEvent<HTMLSelectElement>) => {
    const newChoice = e.target.value;
    setCameraChoice(newChoice);
    if (isScanning) startScanner(newChoice);
  };

  // Focus the panel, lock page scroll, and turn the camera off when the popup closes.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus();
    return () => {
      cameraRef.current?.stop();
      document.body.style.overflow = previousOverflow;
      previous?.focus?.();
    };
  }, []);

  // Focus OK when the not-found popup opens.
  useEffect(() => {
    if (popupOpen) okRef.current?.focus();
  }, [popupOpen]);

  // Escape closes the top popup only.
  const closeRef = useRef({ onClose, closeNotFound, popupOpen });
  useEffect(() => {
    closeRef.current = { onClose, closeNotFound, popupOpen };
  });
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (closeRef.current.popupOpen) closeRef.current.closeNotFound();
      else closeRef.current.onClose();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, []);

  const cameraOptions = [
    ...FACING_MODE_CHOICES.map((camera) => ({ value: camera.value, label: camera.label })),
    ...detectedCameras.map((camera, cameraNumber) => ({
      value: camera.id,
      label: camera.label || `Camera ${cameraNumber + 1}`,
    })),
  ];

  return (
    <div className="attendance-scanner-scrim">
      <div
        ref={panelRef}
        className="attendance-scanner"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        {/* Header */}
        <div className="attendance-scanner-head">
          <div className="attendance-scanner-head-text">
            <div className="attendance-scanner-eyebrow">ID Scanner</div>
            <h2 id={titleId} className="attendance-scanner-title">
              {eventName}
            </h2>
            <div className="attendance-scanner-sub">{eventSubtitle}</div>
          </div>
          <button type="button" className="attendance-scanner-close" aria-label="Close Scanner" onClick={onClose}>
            <i className="bi bi-x-lg" aria-hidden="true" />
          </button>
        </div>

        {/* Body */}
        <div className="attendance-scanner-body">
          <div className="attendance-scanner-main">
            {!isSecure && (
              <div className="attendance-scanner-status attendance-scanner-status-danger" role="alert">
                <i className="bi bi-shield-exclamation" aria-hidden="true" />
                The camera only works over HTTPS. Open this page with https://.
              </div>
            )}

            <div className="attendance-scanner-camera-row">
              <label className="attendance-scanner-camera-select">
                <span className="attendance-scanner-label">Camera</span>
                <select className="attendance-scanner-select" value={cameraChoice} onChange={handleCameraChange} disabled={isStarting}>
                  {cameraOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              {isScanning ? (
                <button type="button" className="attendance-scanner-button attendance-scanner-button-stop" onClick={stopScanner}>
                  <i className="bi bi-stop-fill" aria-hidden="true" />
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="attendance-scanner-button"
                  onClick={() => startScanner()}
                  disabled={isStarting}
                >
                  <i className="bi bi-camera-video-fill" aria-hidden="true" />
                  {isStarting ? "Starting..." : "Start Camera"}
                </button>
              )}
            </div>

            <div className="attendance-scanner-viewport">
              <video
                ref={videoRef}
                className={`attendance-scanner-video ${cameraChoice === "user" ? "attendance-scanner-video-mirrored" : ""}`.trim()}
                playsInline
                muted
                aria-label="Camera preview for scanning student ID barcodes"
              />
              {isScanning ? (
                <div className="attendance-scanner-hint">
                  {popupOpen ? "Paused while you answer the popup" : "Scanning · Hold the barcode anywhere in view"}
                </div>
              ) : (
                <div className="attendance-scanner-placeholder">
                  <i className="bi bi-upc-scan" aria-hidden="true" />
                  <span className="attendance-scanner-placeholder-title">Press Start Camera to scan student IDs</span>
                  <span>The camera only works over HTTPS. Your browser will ask for permission the first time.</span>
                </div>
              )}
              {flash && (
                <div
                  key={flash.shownAt}
                  className={`attendance-scanner-flash attendance-scanner-flash-${flash.tone}`}
                  aria-hidden="true"
                />
              )}
            </div>

            <div role="status" aria-live="polite" className="attendance-scanner-status-area">
              {statusMessage && (
                <div
                  key={statusMessage.shownAt}
                  className={`attendance-scanner-status attendance-scanner-status-${statusMessage.tone}`}
                >
                  <i className={`bi bi-${statusMessage.icon}`} aria-hidden="true" />
                  {statusMessage.text}
                </div>
              )}
            </div>
          </div>

          <div className="attendance-scanner-side">
            <div className="attendance-scanner-count">
              <div className="attendance-scanner-count-label">Checked In</div>
              <div className="attendance-scanner-count-value">
                {checkedIn} / {total}
              </div>
              <div className="attendance-scanner-count-sub">
                {total - checkedIn === 0 ? "Everyone is here" : `${total - checkedIn} not checked in`}
              </div>
            </div>

            <div>
              <h3 className="attendance-scanner-recent-head">Recent Scans</h3>
              {recent.length === 0 ? (
                <p className="attendance-scanner-recent-empty">No scans yet.</p>
              ) : (
                <ul className="attendance-scanner-recent">
                  {recent.map((scan) => (
                    <li key={scan.key} className="attendance-scanner-recent-row">
                      <i className={`bi bi-${scan.icon} attendance-tone-${scan.tone}`} aria-hidden="true" />
                      <div className="attendance-scanner-recent-text">
                        <div className="attendance-scanner-recent-name">{scan.name}</div>
                        <div className="attendance-scanner-recent-sub">{scan.sub}</div>
                      </div>
                      <span className={`attendance-scanner-recent-status attendance-tone-${scan.tone}`}>{scan.status}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>

        {/* Footer */}
        <p className="attendance-scanner-foot">
          Reads the Code 39 and Code 128 barcodes on HSE student IDs. The card can be tilted, sideways or upside down.
          If it will not read, move it a little closer or farther until the bars look sharp.
        </p>
      </div>

      {notFound !== null && (
        <div className="attendance-scanner-prompt-scrim">
          <div className="attendance-scanner-prompt" role="alertdialog" aria-modal="true" aria-labelledby={promptTitleId}>
            <div className="attendance-scanner-prompt-head">
              <i className="bi bi-person-x" aria-hidden="true" />
              <h3 id={promptTitleId}>{MISS_TITLE[notFound.reason]}</h3>
            </div>
            <div className="attendance-scanner-prompt-who">
              {notFound.name ? `${notFound.name} · ID ${notFound.scannedId}` : `ID ${notFound.scannedId}`}
            </div>
            <p>{missBody(notFound.reason, eventName)}</p>
            <div className="attendance-scanner-prompt-actions">
              <button ref={okRef} type="button" className="attendance-scanner-button" onClick={closeNotFound}>
                OK
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}

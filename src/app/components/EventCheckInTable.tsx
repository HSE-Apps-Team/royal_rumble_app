import React from "react";
import "bootstrap-icons/font/bootstrap-icons.css";
import { formatEventDates } from "@/lib/formatEventDates";

interface EventRow {
  eventId: number;
  name: string | null;
  date: string | null;
  time: string | null;
  date2?: string | null;
  time2?: string | null;
  description: string | null;
  attended: boolean;
}

// A mentor's events and whether they are checked in. Admins check mentors in
// by scanning their student ID at the event (see AttendanceScanner), so this
// table is read-only.
export default function EventCheckInTable({ events }: { events: EventRow[] }) {
  const tableStyle: React.CSSProperties = {
    borderCollapse: "collapse",
    width: "85%",
    margin: "20px auto",
    border: "4px solid var(--primaryBlue)",
    fontFamily: "Poppins, sans-serif",
    tableLayout: "fixed",
  };

  const headerCellStyle: React.CSSProperties = {
    backgroundColor: "var(--primaryBlue)",
    color: "white",
    fontWeight: "bold",
    textAlign: "center",
    verticalAlign: "middle",
    padding: "12px",
    border: "2px solid var(--primaryBlue)",
  };

  const cellStyle: React.CSSProperties = {
    backgroundColor: "white",
    color: "var(--textBlack)",
    textAlign: "center",
    verticalAlign: "middle",
    padding: "12px",
    border: "2px solid var(--primaryBlue)",
  };

  return (
    <table style={tableStyle}>
      <thead>
        <tr>
          <th style={headerCellStyle}>Event</th>
          <th style={headerCellStyle}>Date(s)</th>
          <th style={headerCellStyle}>Description</th>
          <th style={headerCellStyle}>Attendance</th>
        </tr>
      </thead>
      <tbody>
        {events.map((event) => (
          <tr key={event.eventId}>
            <td style={cellStyle}>{event.name ?? "N/A"}</td>
            <td style={cellStyle}>{formatEventDates(event)}</td>
            <td style={cellStyle}>{event.description ?? "N/A"}</td>
            <td style={cellStyle}>
              {event.attended ? (
                <span style={{ color: "var(--primaryBlue)", fontWeight: "bold" }}>
                  <i className="bi bi-check-circle-fill" style={{ marginRight: "6px" }} />
                  Checked In
                </span>
              ) : (
                <span style={{ color: "var(--secondarySilver)" }}>
                  Scan your student ID at the event
                </span>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

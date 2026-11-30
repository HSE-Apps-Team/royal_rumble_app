import NextAuth from "next-auth";
import MicrosoftEntraID from "next-auth/providers/microsoft-entra-id";

const isDevMode = process.env.DEV_MODE === "true";

// The Entra object ID (`oid` claim) — stable per account, unlike email.
function getOid(profile: unknown): string | null {
  const oid = (profile as { oid?: unknown } | null | undefined)?.oid;
  return typeof oid === "string" && oid.trim() ? oid.trim() : null;
}

export const { handlers, signIn, signOut, auth } = NextAuth({
  providers: isDevMode
    ? []
    : [
        MicrosoftEntraID({
          clientId: process.env.AUTH_MICROSOFT_ENTRA_ID_ID!,
          clientSecret: process.env.AUTH_MICROSOFT_ENTRA_ID_SECRET!,
          issuer: `https://login.microsoftonline.com/${process.env.AUTH_MICROSOFT_ENTRA_TENANT_ID}/v2.0`,
          authorization: {
            params: { prompt: "select_account" },
          },
        }),
      ],

  // With the JWT strategy, Auth.js re-issues the session cookie with a fresh
  // 30-minute expiry on every session read (each request through
  // middleware.ts, and each useSession() fetch), so this is a 30-minute
  // INACTIVITY timeout, not a hard cap. `updateAge` only applies to the
  // database strategy and is ignored here. See docs/ARCHITECTURE.md.
  session: {
    strategy: "jwt",
    maxAge: 30 * 60,
  },

  callbacks: {
    async signIn({ user, profile }) {
      const oid = getOid(profile);

      if (!oid && !user.email) {
        console.warn("[auth] Sign-in rejected: provider returned neither an oid nor an email.");
        return false;
      }

      const { resolveSignInUser } = await import("@/lib/userIdentity");
      const dbUser = await resolveSignInUser({ oid, email: user.email });

      if (!dbUser) {
        user.job = "UNREGISTERED";
        return true;
      }

      user.id = String(dbUser.id);
      user.job = (dbUser.job ?? "").trim().toUpperCase();

      return true;
    },

    async jwt({ token, user, profile }) {
      if (user) {
        if (typeof user.id === "string") {
          token.userId = user.id;
        }

        if (typeof user.job === "string") {
          token.job = user.job;
        }
      }

      if (profile) {
        const oid = getOid(profile);
        if (oid) token.oid = oid;
      }

      return token;
    },

    async session({ session, token }) {
      if (session.user) {
        if (typeof token.userId === "string") {
          session.user.id = token.userId;
        }

        if (typeof token.job === "string") {
          session.user.job = token.job;
        }

        if (typeof token.oid === "string") {
          session.user.oid = token.oid;
        }
      }

      return session;
    },
  },
});

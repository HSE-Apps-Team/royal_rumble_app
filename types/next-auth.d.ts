import { DefaultSession } from "next-auth"

declare module "next-auth" {
  interface Session {
    user: {
      id: string
      job: string
      /** Microsoft Entra object ID; absent on sessions issued before oid matching. */
      oid?: string
    } & DefaultSession["user"]
  }

  interface User {
    id: string
    job: string
  }
}

declare module "next-auth/jwt" {
  interface JWT {
    userId: string
    job: string
    oid?: string
  }
}

export {}

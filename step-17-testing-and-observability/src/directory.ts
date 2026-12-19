import { NotFoundError, ValidationError } from "./errors";

export interface CompanySummary {
  orgId: string;
  name: string;
  role: string;
}

export interface InvitationResult {
  id: string;
  email: string;
  role: string;
  expiresAt: string;
}

/**
 * Membership changes go through D1, where Better Auth's organization plugin
 * keeps companies, members and invitations. The tools re-check membership on
 * every request, so a removed member loses access on their next call.
 */
export interface MembershipDirectory {
  listForUser(userId: string): Promise<CompanySummary[]>;
  invite(input: {
    organizationId: string;
    inviterId: string;
    email: string;
    role: string;
  }): Promise<InvitationResult>;
  remove(input: {
    organizationId: string;
    identifier: string;
  }): Promise<{ memberId: string; email: string }>;
}

const INVITE_DAYS = 7;

export function d1Directory(db: D1Database): MembershipDirectory {
  return {
    async listForUser(userId) {
      const result = await db
        .prepare(
          `SELECT o."id" AS "orgId", o."name" AS "name", m."role" AS "role"
           FROM "member" AS m
           JOIN "organization" AS o ON o."id" = m."organizationId"
           WHERE m."userId" = ?
           ORDER BY o."createdAt" ASC, o."name" ASC`,
        )
        .bind(userId)
        .all<CompanySummary>();
      return result.results;
    },

    async invite({ organizationId, inviterId, email, role }) {
      const member = await db
        .prepare(
          `SELECT 1 AS "found"
           FROM "member" AS m
           JOIN "user" AS u ON u."id" = m."userId"
           WHERE m."organizationId" = ? AND lower(u."email") = lower(?)
           LIMIT 1`,
        )
        .bind(organizationId, email)
        .first<{ found: number }>();
      if (member !== null) {
        throw new ValidationError("That person is already a member.");
      }

      const pending = await db
        .prepare(
          `SELECT 1 AS "found" FROM "invitation"
           WHERE "organizationId" = ? AND lower("email") = lower(?)
             AND "status" = 'pending' LIMIT 1`,
        )
        .bind(organizationId, email)
        .first<{ found: number }>();
      if (pending !== null) {
        throw new ValidationError(
          "An invitation is already pending for that email.",
        );
      }

      const now = new Date();
      const expiresAt = new Date(
        now.getTime() + INVITE_DAYS * 24 * 60 * 60 * 1000,
      ).toISOString();
      const id = crypto.randomUUID();
      await db
        .prepare(
          `INSERT INTO "invitation"
             ("id", "organizationId", "email", "role", "status", "expiresAt",
              "createdAt", "inviterId")
           VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
        )
        .bind(
          id,
          organizationId,
          email,
          role,
          expiresAt,
          now.toISOString(),
          inviterId,
        )
        .run();

      return { id, email, role, expiresAt };
    },

    async remove({ organizationId, identifier }) {
      const byEmail = identifier.includes("@");
      const row = await db
        .prepare(
          `SELECT m."id" AS "memberId", m."userId" AS "userId",
                  u."email" AS "email", m."role" AS "role"
           FROM "member" AS m
           JOIN "user" AS u ON u."id" = m."userId"
           WHERE m."organizationId" = ?
             AND ${byEmail ? 'lower(u."email") = lower(?)' : 'm."id" = ?'}
           LIMIT 1`,
        )
        .bind(organizationId, identifier)
        .first<{ memberId: string; userId: string; email: string; role: string }>();
      if (row === null) {
        throw new NotFoundError("Member not found.");
      }

      if (row.role === "admin" || row.role === "owner") {
        const admins = await db
          .prepare(
            `SELECT count(*) AS "count" FROM "member"
             WHERE "organizationId" = ? AND "role" IN ('admin', 'owner')`,
          )
          .bind(organizationId)
          .first<{ count: number }>();
        if ((admins?.count ?? 0) <= 1) {
          throw new ValidationError(
            "A company must keep at least one admin. Add another admin first.",
          );
        }
      }

      await db
        .prepare(`DELETE FROM "member" WHERE "id" = ? AND "organizationId" = ?`)
        .bind(row.memberId, organizationId)
        .run();
      return { memberId: row.memberId, email: row.email };
    },
  };
}

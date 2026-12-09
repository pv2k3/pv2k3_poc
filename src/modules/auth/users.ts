import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { db } from "../../config/database.ts";
import { HttpError, issueKey } from "./auth.service.ts";

const scrypt = promisify(scryptCallback) as (password: string, salt: Buffer, length: number) => Promise<Buffer>;
const keyLength = 64;
export const tokenLifetimeMs = 60 * 60 * 1000;
// "user" is the public name of the read role; "admin" may also use the admin API.
export type Role = "user" | "admin";
const scopeOf = (role: Role) => (role === "admin" ? "admin" : "read");

export async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return "scrypt$" + salt.toString("hex") + "$" + (await scrypt(password, salt, keyLength)).toString("hex");
}

async function verifyPassword(password: string, stored: string) {
  const [kind, salt, hash] = stored.split("$");
  if (kind !== "scrypt" || !salt || !hash) return false;
  const expected = Buffer.from(hash, "hex");
  const actual = await scrypt(password, Buffer.from(salt, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

// Compared against when the email is unknown so a wrong email and a wrong password take the same time.
const decoy = hashPassword("decoy-password-for-timing");

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export async function createUser(email: string, password: string, role: Role) {
  const address = normalizeEmail(email);
  const passwordHash = await hashPassword(password);
  return db.$transaction(async tx => {
    if (await tx.loginUser.findUnique({ where: { email: address } })) throw new HttpError(409, "A user with this email already exists");
    const client = await tx.apiClient.create({ data: { name: "user:" + address, scope: scopeOf(role), rateLimit: role === "admin" ? 600 : 120 } });
    const user = await tx.loginUser.create({ data: { email: address, passwordHash, role: scopeOf(role), clientId: client.id } });
    return { id: user.id, email: user.email, role, clientId: client.id };
  });
}

// Checks the password, then issues a one-hour bearer key. A user may ask for their own role or a lower one.
export async function login(email: string, password: string, role: Role) {
  const user = await db.loginUser.findUnique({ where: { email: normalizeEmail(email) } });
  const passwordOk = await verifyPassword(password, user ? user.passwordHash : await decoy);
  const allowed = !!user && passwordOk && (role === "user" || user.role === "admin");
  if (!user || !allowed) throw new HttpError(401, "Email, password or role is not valid");
  const expiresAt = new Date(Date.now() + tokenLifetimeMs);
  const { token } = await db.$transaction(async tx => {
    const client = await tx.apiClient.findUnique({ where: { id: user.clientId } });
    if (!client) throw new HttpError(401, "Email, password or role is not valid");
    // The key carries the client's scope, so a requested "user" login for an admin gets a separate read-only client.
    if (role === "user" && client.scope === "admin") {
      const reader = await tx.apiClient.upsert({ where: { name: "user-read:" + user.email }, update: {},
        create: { name: "user-read:" + user.email, scope: "read", rateLimit: 120 } });
      return issueKey(tx, reader.id, expiresAt);
    }
    return issueKey(tx, client.id, expiresAt);
  });
  return { token, expiresAt, role };
}

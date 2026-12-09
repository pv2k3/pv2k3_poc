// Usage: node scripts/create-user.ts <email> <password> <user|admin>
import { db } from "../src/config/database.ts";
import { createUser } from "../src/modules/auth/users.ts";
import { configuration } from "../src/config/env.ts";
configuration("admin");
const [email, password, role] = process.argv.slice(2);
if (!email || !password || (role !== "user" && role !== "admin")) {
  console.error("Usage: node scripts/create-user.ts <email> <password> <user|admin>");
  process.exit(2);
}
if (password.length < 10) { console.error("Password must be at least 10 characters"); process.exit(2); }
try {
  console.log(JSON.stringify(await createUser(email, password, role)));
} finally {
  await db.$disconnect();
}

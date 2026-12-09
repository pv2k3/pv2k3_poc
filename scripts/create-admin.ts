import { db } from "../src/config/database.ts";
import { issueKey } from "../src/modules/auth/auth.service.ts";
import { configuration } from "../src/config/env.ts";
configuration("admin");
try {
  const result = await db.$transaction(async tx => {
    const client = await tx.apiClient.upsert({ where: { name: "local-admin" }, update: {},
      create: { name: "local-admin", scope: "admin", rateLimit: 600 } });
    return issueKey(tx, client.id);
  });
  console.log(JSON.stringify(result));
} finally {
  await db.$disconnect();
}

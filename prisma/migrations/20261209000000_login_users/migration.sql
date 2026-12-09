CREATE TABLE "LoginUser" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "role" TEXT NOT NULL CHECK ("role" IN ('read', 'admin')),
    "clientId" UUID NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "LoginUser_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "LoginUser_clientId_fkey" FOREIGN KEY ("clientId") REFERENCES "ApiClient"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "LoginUser_email_key" ON "LoginUser"("email");
CREATE UNIQUE INDEX "LoginUser_clientId_key" ON "LoginUser"("clientId");

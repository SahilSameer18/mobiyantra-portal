import app from "./src/app.js";
import { connectDB } from "./src/config/db.js";
import { env } from "./src/config/env.js";
import { startAutoPunchOut } from "./src/modules/attendance/attendance.auto-punch-out.js";
import { startLoginStatusSync } from "./src/modules/auth/auth.login-status.js";
import { initializeOrganizationOptions } from "./src/modules/organizations/organizations.service.js";
import { Payslip } from "./src/modules/payslips/payslip.model.js";
import { startLeaveDecisionEmailWorker } from "./src/modules/leave/leave-email.service.js";

try {
  // The signup dropdowns must be ready before requests are accepted.
  await connectDB();
  await initializeOrganizationOptions();
  // Concurrent publications rely on the monthly unique index, including on a fresh database.
  await Payslip.init();
  const server = app
    .listen(env.PORT, () => {
      console.log(`Server is running on port ${env.PORT}`);
    })
    .on("error", () => {
      // For example, another process may already be using this port.
      console.error("Server failed to start");
      process.exit(1);
    });
  server.once("listening", () => {
    server.once("close", startLoginStatusSync());
    server.once("close", startAutoPunchOut());
    server.once("close", startLeaveDecisionEmailWorker());
  });
} catch {
  console.error("Server startup failed");
  process.exit(1);
}

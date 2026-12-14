import "dotenv/config";
import express from "express";
import cors from "cors";

import { connectDB } from "./config/database";
import { initializeStorage } from "./config/storage";
import { initializeQueue } from "./config/queue";
import emailRoutes from "./routes/email.routes";
import { errorHandler } from "./middlewares/error.middlware";

const app = express();

const managed = Boolean(process.send) && process.env.PORT === "0";
const port = managed ? 0 : Number(process.env.PORT) || 3000;
if (managed) process.on("disconnect", () => process.exit(0));

app.use(
  cors({
    origin: "http://localhost:5173",
  })
);

app.use(express.json());

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "Email Intelligence API is running",
  });
});

// Application routes
app.use("/api/emails", emailRoutes);

// Handle unknown routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    message: "Route not found",
  });
});

// Global error handler
app.use(errorHandler);

const startServer = async () => {
  try {
    await connectDB();

    initializeStorage();

    await initializeQueue();

    const server = app.listen(port, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") return;
      console.log(`Server running on port ${address.port}`);
      if (managed) process.send?.({ type: "workspace-ready", port: address.port });
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
};

startServer();

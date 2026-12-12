import "dotenv/config";
import express from "express";
import cors from "cors";

import { connectDB } from "./config/database";
import { initializeStorage } from "./config/storage";
import { initializeQueue } from "./config/queue";
import emailRoutes from "./routes/email.routes";
import { errorHandler } from "./middlewares/error.middlware";

const app = express();

const PORT = Number(process.env.PORT) || 3000;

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

    app.listen(PORT, "127.0.0.1", () => {
      console.log(`Server running on port ${PORT}`);
    });
  } catch (error) {
    console.error("Server startup failed:", error);
    process.exit(1);
  }
};

startServer();
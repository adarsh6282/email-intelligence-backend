import express, { type Express } from "express";
import cors from "cors";

import emailRouter from "./routes/email.routes.js";

export function createApp(): Express {
  const app = express();

  app.disable("x-powered-by");

  // Middlewares
  app.use(
    cors({
      origin: "http://localhost:5173",
      credentials: true,
    })
  );

  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));


  app.use("/api/emails", emailRouter);

  // Register your existing global error middleware here.

  return app;
}
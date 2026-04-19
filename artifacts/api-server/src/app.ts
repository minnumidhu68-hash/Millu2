import express, { type Express } from "express";
import cors from "cors";
import pinoHttp from "pino-http";
import path from "path";
import { fileURLToPath } from "url";
import router from "./routes";
import { logger } from "./lib/logger";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app: Express = express();

app.use(
  pinoHttp({
    logger,
    serializers: {
      req(req) {
        return {
          id: req.id,
          method: req.method,
          url: req.url?.split("?")[0],
        };
      },
      res(res) {
        return {
          statusCode: res.statusCode,
        };
      },
    },
  }),
);
app.use(cors());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

app.use("/api", router);

app.get("/api/download/extension", (_req, res) => {
  const xpiPath = path.join(__dirname, "..", "wingo-bot.xpi");
  res.setHeader("Content-Type", "application/x-xpinstall");
  res.setHeader("Content-Disposition", 'attachment; filename="wingo-bot-v1.1.xpi"');
  res.sendFile(xpiPath);
});

export default app;

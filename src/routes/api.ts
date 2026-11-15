import { Hono } from "hono";
import type { Env } from "../types";
import { postsRouter } from "./posts";
import { tagsRouter } from "./tags";
import { searchRouter } from "./search";
import { findRouter } from "./find";
import { infoRouter } from "./info";
import { exportRouter } from "./export";
import { objectSlotsRouter } from "./object-slots";
import { objectDownloadsRouter } from "./object-downloads";

export const api = new Hono<Env>();

api.route("/posts", postsRouter);
api.route("/tags", tagsRouter);
api.route("/search", searchRouter);
api.route("/find", findRouter);
api.route("/info", infoRouter);
api.route("/export", exportRouter);
api.route("/o/slots", objectSlotsRouter);
api.route("/o/downloads", objectDownloadsRouter);

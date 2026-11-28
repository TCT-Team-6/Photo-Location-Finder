import { Router, type IRouter } from "express";
import healthRouter from "./health";
import investigationsRouter from "./investigations";
import storageRouter from "./storage";
import casesRouter from "./cases";
import guideRouter from "./guide";
import guestRouter from "./guest";
import importsRouter from "./imports";

const router: IRouter = Router();

router.use(healthRouter);
// Before the signed-in routers: guest endpoints are unauthenticated and stateless.
router.use(guestRouter);
router.use(storageRouter);
router.use(casesRouter);
router.use(importsRouter);
router.use(guideRouter);
router.use(investigationsRouter);

export default router;

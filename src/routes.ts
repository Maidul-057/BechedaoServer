import { Router } from "express";
import { analyticsRouter } from "./modules/analytics/analytics.routes.js";
import { assistantRouter } from "./modules/assistant/assistant.routes.js";
import { categoriesRouter } from "./modules/categories/categories.routes.js";
import { contactRouter } from "./modules/contact/contact.routes.js";
import { listingsRouter } from "./modules/listings/listings.routes.js";
import { notificationsRouter } from "./modules/notifications/notifications.routes.js";
import { ordersRouter } from "./modules/orders/orders.routes.js";
import { paymentsRouter } from "./modules/payments/payments.routes.js";
import { reviewsRouter } from "./modules/reviews/reviews.routes.js";
import { applicationsRouter } from "./modules/seller-applications/applications.routes.js";
import { uploadsRouter } from "./modules/uploads/uploads.routes.js";
import { usersRouter } from "./modules/users/users.routes.js";

export const apiRouter = Router();

apiRouter.use("/analytics", analyticsRouter);
apiRouter.use("/assistant", assistantRouter);
apiRouter.use("/categories", categoriesRouter);
apiRouter.use("/contact", contactRouter);
apiRouter.use("/listings", listingsRouter);
apiRouter.use("/notifications", notificationsRouter);
apiRouter.use("/orders", ordersRouter);
apiRouter.use("/payments", paymentsRouter);
apiRouter.use("/reviews", reviewsRouter);
apiRouter.use("/seller-applications", applicationsRouter);
apiRouter.use("/uploads", uploadsRouter);
apiRouter.use("/users", usersRouter);

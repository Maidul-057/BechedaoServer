import app from "./app.js";
import { env } from "./config/env.js";

app.listen(env.PORT, () => {
  console.log(`Bechedaw API listening on ${env.SERVER_URL}`);
});

export default app;

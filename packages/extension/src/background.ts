import { getChromeApi } from "./chrome-api";
import { createExtensionController } from "./worker-core";

// Register MV3 lifecycle and messaging listeners synchronously at top level.
const controller = createExtensionController({ api: getChromeApi() });
controller.registerListeners();

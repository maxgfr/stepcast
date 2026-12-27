/**
 * Whether the demos are also kept on a storage of the user's own.
 *
 * Everything else about it (`sync.ts`, and localkeep behind it) is loaded once it is set up, or when
 * its panel is opened. While it is off, the app starts and works as if none of it existed.
 */
import { syncSwitch } from "localkeep/switch";

export const sync = syncSwitch("stepcast", () => import("./sync"));

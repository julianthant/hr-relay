import { createProfileBrowserClosure } from "../../storage/browser-root-closure.js";
import { createNativeBrowserProbe } from "./native-browser.js";

export const profileBrowserClosure = createProfileBrowserClosure(createNativeBrowserProbe);

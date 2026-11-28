/**
 * Every user-facing string lives under src/strings so wording can be reviewed in one place and the
 * UI can be translated later (English only for now). Functions are used where a sentence needs values.
 */
import { activity } from "./activity";
import { auth } from "./auth";
import { clientIp } from "./clientIp";
import { common, glossary } from "./common";
import { domains } from "./domains";
import { guide } from "./guide";
import { layout } from "./layout";
import { routes } from "./routes";
import { settings } from "./settings";

export const S = { common, glossary, layout, auth, routes, hostnames: routes.hostnames, domains, activity, settings, guide, clientIp } as const;
export type Glossary = keyof typeof glossary;


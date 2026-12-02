// Passed to Bun with --preload by the website, jobs, and development commands, so Infisical secrets are loaded once, before configuration is read.
import {preloadInfisicalSecrets} from "./utils/infisical"

await preloadInfisicalSecrets()

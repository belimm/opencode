export * as ConfigSandbox from "./sandbox.js"

import { Schema } from "effect"
import { optional } from "../schema.js"

export class Info extends Schema.Class<Info>("Config.Sandbox")({
  network: Schema.Literals(["on", "off"]).pipe(optional).annotate({
    description: "Whether sandboxed commands can reach the network. off still allows localhost. Defaults to on.",
  }),
  write: Schema.String.pipe(Schema.Array, optional).annotate({
    description:
      "Extra paths sandboxed commands can write to, besides the project, temp folders and package caches. A leading ~ is the home folder.",
  }),
  deny_read: Schema.String.pipe(Schema.Array, optional).annotate({
    description:
      "Extra paths sandboxed commands cannot read, besides the built-in credential folders. A leading ~ is the home folder.",
  }),
  env_allow: Schema.String.pipe(Schema.Array, optional).annotate({
    description: "Names of credential-like environment variables that sandboxed commands still receive.",
  }),
}) {}

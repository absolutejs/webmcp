// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  {
    from: "@absolutejs/webmcp",
    name: "createWebMcpEffectCatalog",
    methods: ["check"],
  },
  { from: "@absolutejs/webmcp", name: "validateWebMcpTool" },
];
function inspect(input, { absent, unknown }) {
  function web(r, c) {
    if (c.name === "validateWebMcpTool") {
      const name = r.get("name"),
        description = r.get("description"),
        cap = c.argumentLiteral(1, "maxDescriptionLength");
      r.text("name");
      r.text("description");
      r.callback("execute");
      r.object("inputSchema");
      if (r.get("outputSchema") !== absent) r.object("outputSchema");
      if (typeof name === "string" && !/^[A-Za-z0-9_.-]{1,128}$/.test(name))
        r.errors.add("Invalid WebMCP tool name");
      if (cap !== absent)
        range(r, "maxDescriptionLength", cap, 1, Number.MAX_SAFE_INTEGER, true);
      if (
        typeof description === "string" &&
        description.length >
          (cap === absent ? 4096 : typeof cap === "number" ? cap : Infinity)
      )
        r.errors.add("Tool description exceeds its limit");
      return;
    }
    const rows = c.method
      ? c.receiverMembers?.("$self")
      : list(r, "actions", r.get("$self"), c.members?.("$self", "list"));
    if (c.method) r.text("name");
    if (!rows) {
      r.pending.add("catalog");
      return;
    }
    const names = new Set();
    let opaque = false;
    const hint = r.get("annotations.readOnlyHint");
    if (c.method && hint === unknown) r.pending.add("readOnlyHint");
    else if (c.method && hint !== absent && typeof hint !== "boolean")
      r.errors.add("Use a boolean readOnlyHint");
    for (const action of rows) {
      const name = action.literal("transportName"),
        risk = action.literal("risk");
      text(r, "transport name", name);
      text(r, "risk", risk);
      if (name === unknown) opaque = true;
      if (typeof name === "string") {
        if (names.has(name)) r.errors.add("Duplicate catalog transport name");
        names.add(name);
      }
      const effects = list(
        r,
        "effects",
        action.literal("authorization.effects"),
        action.items?.("authorization.effects"),
        true,
      );
      for (const item of effects ?? [])
        text(r, "catalog effect", item.literal("$self"));
      if (
        c.method &&
        name === r.get("name") &&
        hint === true &&
        ((risk !== unknown && risk !== "R0") ||
          (effects &&
            (effects.length !== 1 ||
              (effects[0].literal("$self") !== unknown &&
                effects[0].literal("$self") !== "read"))))
      )
        r.errors.add("Read-only hints require R0 with only the read effect");
    }
    const target = r.get("name");
    if (c.method && !opaque && typeof target === "string" && !names.has(target))
      r.errors.add("Tool absent from the effect catalog");
  }
  function range(r, key, v, min, max, integer = false) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "number" ||
      !Number.isFinite(v) ||
      v < min ||
      v > max ||
      (integer && !Number.isSafeInteger(v))
    )
      r.errors.add("Invalid range for " + key);
  }
  function list(r, key, v, items, nonempty = false) {
    if (!items && v === unknown) r.pending.add(key);
    else if (!items || (nonempty && !items.length))
      r.errors.add(
        "Provide " + (nonempty ? "a nonempty list" : "a list") + " for " + key,
      );
    return items;
  }
  function text(r, key, v) {
    if (v === unknown) r.pending.add(key);
    else if (typeof v !== "string" || !v.trim())
      r.errors.add("Provide nonblank " + key);
  }
  web(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "webmcp diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};

// The runtime uses a linear yes path and forward-only no jumps. Remap by
// identity, including the end sentinel. Never silently redirect a live branch.
export function editSteps(actions, change) {
  const next = actions.slice();
  const targets = new Map(
    actions
      .filter((a) => a.type === "condition")
      .map((a) => [a, actions[a.ifFalse] ?? null]),
  );
  const { from, to, item } = change;
  if (from != null) next.splice(from, 1);
  if (to != null) next.splice(to, 0, item ?? actions[from]);
  if (next.length > 30) throw Error("A workflow can have up to 30 actions.");
  return next.map((a, i) => {
    if (a.type === "move_stage" && i !== next.length - 1)
      throw Error("The stage change must be last.");
    if (a.type !== "condition") return a;
    const target = targets.get(a);
    const index = target == null ? next.length : next.indexOf(target);
    if (index <= i)
      throw Error(
        "Change the No path first. It must lead to a later step or the end.",
      );
    return { ...a, ifFalse: index };
  });
}
export function initial(type) {
  switch (type) {
    case "send_email":
      return { type, templateId: "" };
    case "wait":
      return { type, minutes: 5 };
    case "move_stage":
      return { type, stage: "qualified" };
    case "enable_dnd":
      return { type, channel: "global" };
    case "remove_from_workflow":
      return { type };
    default:
      return { type, value: "" };
  }
}
export function canLink(actions, source, target) {
  return (
    Number.isInteger(source) &&
    actions[source]?.type === "condition" &&
    Number.isInteger(target) &&
    target > source &&
    target <= actions.length
  );
}

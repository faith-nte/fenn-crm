import React, { useState, useRef, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  ReactFlow,
  ReactFlowProvider,
  Handle,
  Position,
  BaseEdge,
  EdgeLabelRenderer,
  Background,
  Controls,
  useReactFlow,
  useUpdateNodeInternals,
  applyNodeChanges,
  getSmoothStepPath,
} from "@xyflow/react";
import {
  Zap,
  Mail,
  Tag,
  Tags,
  Clock3,
  GitFork,
  UserRoundPen,
  ShieldOff,
  LogOut,
  ArrowRightLeft,
  Plus,
  GripVertical,
  ArrowUp,
  ArrowDown,
  Trash2,
  Check,
  Search,
  Flag,
  ChevronLeft,
  Undo2,
  Redo2,
  SlidersHorizontal,
} from "lucide-react";
import "@xyflow/react/dist/style.css";
import "./studio.css";
import { initial, editSteps, canLink } from "./plan.mjs";

const step = 158,
  width = 264,
  height = 86;
function framing(w) {
  const z = Math.min(1, (w - 60) / (width + 74));
  return {
    x: Math.min((w - width * z) / 2, w - (width + 74) * z - 18),
    zoom: z,
  };
}
const kinds = {
  trigger: [Zap, "Trigger", "plum"],
  send_email: [Mail, "Send email", "blue"],
  add_tag: [Tag, "Add tag", "green"],
  remove_tag: [Tags, "Remove tag", "green"],
  wait: [Clock3, "Wait", "amber"],
  condition: [GitFork, "If / else", "purple"],
  update_contact: [UserRoundPen, "Update contact", "blue"],
  enable_dnd: [ShieldOff, "Enable DND", "red"],
  remove_from_workflow: [LogOut, "Remove from workflow", "red"],
  move_stage: [ArrowRightLeft, "Move stage", "blue"],
};
function Badge({ type }) {
  const [Icon, , tone] = kinds[type];
  return (
    <span className={"fs-icon " + tone}>
      <Icon size={19} strokeWidth={1.9} aria-hidden />
    </span>
  );
}
function summary(a, templates) {
  switch (a.type) {
    case "send_email":
      return (
        templates.find((t) => t.id === a.templateId)?.name ||
        "Choose a template"
      );
    case "wait":
      return a.minutes + " min";
    case "condition":
      return a.value ? "Has tag “" + a.value + "”" : "Choose a tag";
    case "enable_dnd":
      return { global: "All channels", sms: "SMS", email: "Email" }[a.channel];
    case "move_stage":
      return a.stage;
    case "remove_from_workflow":
      return "Stop this enrolment";
    default:
      return a.value || "Set a value";
  }
}
const port = (id, type, position, enabled = false) => (
  <Handle
    id={id}
    type={type}
    position={position}
    isConnectable={enabled}
    isConnectableStart={enabled && type === "source"}
    isConnectableEnd={enabled && type === "target"}
  />
);
function Card({ data: d }) {
  const refresh = useUpdateNodeInternals();
  useLayoutEffect(() => {
    refresh(String(d.index));
  }, [refresh, d.index, d.type]);
  const end = d.type === "end",
    trigger = d.type === "trigger";
  return (
    <div
      className={
        "fs-node" +
        (d.active ? " active" : "") +
        (end ? " finish" : "") +
        (d.over ? " over" : "")
      }
    >
      {!trigger && port("in", "target", Position.Top)}
      {!trigger && port("jump", "target", Position.Right, d.receives)}
      {end ? (
        <>
          <Flag size={14} />
          End workflow
        </>
      ) : (
        <>
          <Badge type={d.type} />
          <div className="fs-copy">
            <small>
              {trigger
                ? "TRIGGER"
                : "STEP " + String(d.index + 1).padStart(2, "0")}
            </small>
            <strong>{d.title}</strong>
            <span title={d.text}>{d.text}</span>
          </div>
          {!trigger && !d.readOnly && (
            <GripVertical className="fs-grip" size={17} />
          )}
          {d.type !== "remove_from_workflow" &&
            port("out", "source", Position.Bottom)}
          {d.type === "condition" && (
            <>
              {port("no", "source", Position.Right, !d.readOnly)}
              <span className="fs-no">No</span>
            </>
          )}
        </>
      )}
    </div>
  );
}
function Connector(props) {
  const { sourceX: x, sourceY: y, targetX: tx, targetY: ty, data: d } = props;
  const side = Math.max(x, tx) + 65 + 18 * (d.lane || 0);
  const path = d.jump
    ? "M " +
      x +
      " " +
      y +
      " H " +
      (side - 10) +
      " Q " +
      side +
      " " +
      y +
      " " +
      side +
      " " +
      (y + 10) +
      " V " +
      (ty - 10) +
      " Q " +
      side +
      " " +
      ty +
      " " +
      (side - 10) +
      " " +
      ty +
      " H " +
      tx +
      " m 7 -4 l -7 4 7 4"
    : getSmoothStepPath(props)[0];
  return (
    <>
      <BaseEdge
        path={path}
        style={{
          stroke: d.jump
            ? "var(--branch)"
            : d.yes
              ? "var(--success)"
              : "var(--route)",
          strokeWidth: 1.7,
          strokeDasharray: d.jump ? "5 4" : undefined,
        }}
      />
      {!d.jump && (
        <EdgeLabelRenderer>
          <div
            className="fs-insert nodrag nopan"
            style={{
              transform:
                "translate(-50%,-50%) translate(" +
                (x + tx) / 2 +
                "px," +
                (y + ty) / 2 +
                "px)",
            }}
          >
            {d.yes && <span>Yes</span>}
            {!d.readOnly && (
              <button
                type="button"
                title={"Add action at position " + (d.at + 1)}
                className={d.over ? "over" : ""}
                onClick={() => d.insert(d.at)}
              >
                <Plus size={15} />
              </button>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
const nodeTypes = { step: Card },
  edgeTypes = { route: Connector };
function Field({ label, value, onChange, items, type = "text", ...rest }) {
  return (
    <label>
      {label}
      {items ? (
        <select
          value={value}
          onChange={(e) => onChange(e.target.value)}
          {...rest}
        >
          {items.map(([key, name]) => (
            <option value={key} key={key}>
              {name}
            </option>
          ))}
        </select>
      ) : (
        <input
          type={type}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          {...rest}
        />
      )}
    </label>
  );
}
const labelled = (l) => l.map((t) => [t.id, t.label]);
function Config({
  definition: g,
  data,
  templates,
  index: i,
  commit,
  move,
  remove,
  readOnly,
}) {
  const a = g.actions[i],
    t = data.triggers.find((t) => t.id === g.trigger);
  const switchAction = (type) => {
    if (type === a.type) return;
    if (!confirm("Replace this step and its settings?")) return;
    const next = initial(type);
    if (type === "condition") next.ifFalse = g.actions.length;
    commit({ ...g, actions: g.actions.map((s, j) => (i === j ? next : s)) });
  };
  const change = (patch) =>
    commit({
      ...g,
      actions: g.actions.map((s, j) => (i === j ? { ...s, ...patch } : s)),
    });
  return (
    <fieldset disabled={readOnly}>
      {!a ? (
        <>
          <Field
            label="When this happens"
            value={g.trigger}
            items={labelled(data.triggers.filter((t) => t.available))}
            onChange={(trigger) => commit({ ...g, trigger, stage: null })}
          />
          {t?.config.stage && (
            <Field
              label="Stage"
              value={g.stage || ""}
              items={[["", "Any stage"], ...t.config.stage.map((s) => [s, s])]}
              onChange={(v) => commit({ ...g, stage: v || null })}
            />
          )}
          <details>
            <summary>Unavailable triggers</summary>
            {data.triggers
              .filter((x) => !x.available)
              .map((x) => (
                <p key={x.id}>{x.label}</p>
              ))}
          </details>
        </>
      ) : (
        <>
          <Field
            label="Action"
            value={a.type}
            onChange={switchAction}
            items={data.actions
              .filter(
                (x) =>
                  x.available &&
                  kinds[x.id] &&
                  (x.id !== "move_stage" ||
                    (i === g.actions.length - 1 &&
                      g.trigger.startsWith("opportunity."))),
              )
              .map((x) => [x.id, kinds[x.id][1]])}
          />
          {a.type === "send_email" && (
            <>
              <Field
                label="Marketing template"
                items={[
                  ["", "Choose template"],
                  ...templates.map((t) => [t.id, t.name]),
                ]}
                value={a.templateId}
                onChange={(templateId) =>
                  change({ templateId, templateVersion: undefined })
                }
              />
              <p>Published workflows send automatically after consent checks. Test emails require confirmation.</p>
            </>
          )}
          {["add_tag", "remove_tag", "condition", "update_contact"].includes(
            a.type,
          ) && (
            <Field
              label={a.type === "update_contact" ? "New name" : "Tag"}
              value={a.value}
              maxLength={a.type === "update_contact" ? 120 : 100}
              placeholder={
                a.type === "update_contact" ? "Contact name" : "Enter tag"
              }
              onChange={(value) => change({ value })}
            />
          )}
          {a.type === "wait" && (
            <Field
              label="Delay (minutes)"
              type="number"
              min="1"
              max="129600"
              value={a.minutes}
              onChange={(v) => change({ minutes: v === "" ? "" : Number(v) })}
            />
          )}
          {a.type === "move_stage" && (
            <Field
              label="Target stage"
              items={[
                "new",
                "qualified",
                "consultation",
                "proposal",
                "won",
              ].map((s) => [s, s])}
              value={a.stage}
              onChange={(stage) => change({ stage })}
            />
          )}
          {a.type === "enable_dnd" && (
            <Field
              label="Suppress"
              value={a.channel}
              items={[
                ["global", "All channels"],
                ["email", "Email"],
                ["sms", "SMS"],
              ]}
              onChange={(channel) => change({ channel })}
            />
          )}
          {a.type === "condition" && (
            <>
              <p>
                <b>Yes</b> · Continue to the next step.
              </p>
              <Field
                label="No · Jump to"
                value={a.ifFalse}
                items={Array.from({ length: g.actions.length - i }, (_, k) => {
                  const j = i + 1 + k;
                  return [
                    j,
                    j === g.actions.length
                      ? "End workflow"
                      : j + 1 + " · " + kinds[g.actions[j].type][1],
                  ];
                })}
                onChange={(v) => change({ ifFalse: Number(v) })}
              />
              <p>Or drag the No dot to the right edge of a later step.</p>
            </>
          )}
          {a.type === "remove_from_workflow" && (
            <p>
              Stops this contact here. Subsequent steps only run on paths that
              skip this action.
            </p>
          )}
          {!readOnly && (
            <div className="fs-tools">
              <button
                title="Move up"
                disabled={!i}
                onClick={() => move(i, i - 1)}
              >
                <ArrowUp size={16} />
              </button>
              <button
                title="Move down"
                disabled={i === g.actions.length - 1}
                onClick={() => move(i, i + 1)}
              >
                <ArrowDown size={16} />
              </button>
              <button className="fs-danger" onClick={() => remove(i)}>
                <Trash2 size={15} />
                Remove
              </button>
            </div>
          )}
        </>
      )}
    </fieldset>
  );
}
function Studio({ definition, data, templates, onChange, readOnly }) {
  const [g, setG] = useState(definition),
    [selected, select] = useState(null),
    [slot, setSlot] = useState(null),
    [query, search] = useState(""),
    [warning, warn] = useState(""),
    [over, setOver] = useState(null);
  const [positions, position] = useState([]),
    [linking, link] = useState(null);
  const undo = useRef([]),
    redo = useRef([]),
    board = useRef(null),
    drag = useRef(null),
    suppressClick = useRef(false);
  const [ghost, showGhost] = useState(null);
  const flow = useReactFlow(),
    actions = g.actions,
    n = actions.length;
  const focus = (i) => {
    const el = board.current,
      z = flow.getZoom(),
      { y } = flow.getViewport(),
      level = (i + 1) * step;
    if (y + level * z < 25 || y + (level + height) * z > el.clientHeight - 35)
      flow.setViewport(
        {
          x: flow.getViewport().x,
          y: el.clientHeight / 2 - (level + height / 2) * z,
          zoom: z,
        },
        { duration: 180 },
      );
  };
  useLayoutEffect(() => {
    const el = board.current;
    let last = 0;
    const observer = new ResizeObserver(() => {
      if (!el.clientWidth || el.clientWidth === last) return;
      const first = !last;
      last = el.clientWidth;
      const frame = framing(last);
      flow.setViewport({ ...frame, y: first ? 58 : flow.getViewport().y });
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  function commit(next, record = true) {
    if (readOnly) return;
    if (
      !next.trigger.startsWith("opportunity.") &&
      next.actions.some((s) => s.type === "move_stage")
    ) {
      warn("Remove the stage change before switching triggers.");
      return;
    }
    if (record) {
      undo.current = [...undo.current.slice(-49), g];
      redo.current = [];
    }
    setG(next);
    warn("");
    onChange(next);
  }
  function history(src, dst) {
    dst.current.push(g);
    commit(src.current.pop(), false);
    select(null);
    setSlot(null);
  }
  function mutate(change) {
    try {
      const next = editSteps(actions, change);
      commit({ ...g, actions: next });
      select(change.to ?? null);
      setSlot(null);
      search("");
      if (change.to != null) focus(change.to);
    } catch (e) {
      warn(e.message);
    }
  }
  function move(from, to) {
    if (from !== to) mutate({ from, to });
    else select(from);
  }
  function add(type, to) {
    if (!data.actions.some((a) => a.id === type && a.available) || readOnly)
      return;
    if (type === "move_stage" && !g.trigger.startsWith("opportunity."))
      return warn(
        "Select an opportunity trigger before adding a stage change.",
      );
    mutate({ to, item: initial(type) });
  }
  function insert(at) {
    select(null);
    setSlot(at);
    search("");
    warn("");
  }
  const selectable = data.actions.filter(
    (x) =>
      x.available &&
      kinds[x.id] &&
      [x.label, kinds[x.id][1]]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()),
  );
  const nodes = [],
    edges = [];
  for (let i = -1; i <= n; i++) {
    const a = actions[i],
      type = i < 0 ? "trigger" : i === n ? "end" : a.type;
    const point = positions.find((p) => p.id === String(i));
    nodes.push({
      id: String(i),
      type: "step",
      measured: i === n ? { width: 156, height: 40 } : { width, height },
      position: point?.position ?? {
        x: i === n ? width / 2 - 78 : 0,
        y: (i + 1) * step,
      },
      draggable: !!a && !readOnly,
      selectable: i < n,
      ariaLabel: i === n ? "End workflow" : kinds[type][1],
      data: {
        index: i,
        type,
        readOnly,
        active: selected === i,
        over: over === i,
        receives: linking != null && canLink(actions, linking, i),
        title: a
          ? kinds[type][1]
          : data.triggers.find((t) => t.id === g.trigger)?.label,
        text: a ? summary(a, templates) : g.stage || "Workflow trigger",
      },
    });
    if (i === n || type === "remove_from_workflow") continue;
    edges.push({
      id: "go" + i,
      type: "route",
      source: String(i),
      target: String(i + 1),
      sourceHandle: "out",
      targetHandle: "in",
      data: {
        at: i + 1,
        insert,
        over: over === i + 1,
        yes: type === "condition",
        readOnly,
      },
    });
    if (type === "condition")
      edges.push({
        id: "no" + i,
        type: "route",
        source: String(i),
        sourceHandle: "no",
        target: String(a.ifFalse),
        targetHandle: "jump",
        data: {
          jump: true,
          lane: actions
            .slice(0, i)
            .filter((s) => s.type === "condition" && s.ifFalse >= i).length,
        },
      });
  }
  const target = (y) => Math.max(0, Math.min(n - 1, Math.round(y / step) - 1));
  const indexAt = (e) =>
    Math.max(
      0,
      Math.min(
        n,
        Math.floor(
          (flow.screenToFlowPosition({ x: e.clientX, y: e.clientY }).y -
            height / 2) /
            step,
        ),
      ),
    );
  function clearDrag() {
    drag.current = null;
    showGhost(null);
    setOver(null);
  }
  function inside(e) {
    const b = board.current.getBoundingClientRect();
    return (
      e.clientX >= b.left &&
      e.clientX <= b.right &&
      e.clientY >= b.top &&
      e.clientY <= b.bottom
    );
  }
  const valid = (c) =>
    c.sourceHandle === "no" &&
    c.targetHandle === "jump" &&
    canLink(actions, Number(c.source), Number(c.target));
  return (
    <div className="fs-studio">
      {ghost && (
        <div
          className="fs-ghost"
          aria-hidden
          style={{ left: ghost.x, top: ghost.y }}
        >
          <Badge type={ghost.id} />
          {kinds[ghost.id][1]}
        </div>
      )}
      <div
        className="fs-board"
        ref={board}
        onKeyDownCapture={(e) => {
          const key = e.target.closest(".react-flow__node")?.dataset.id;
          if (
            key != null &&
            Number(key) < n &&
            (e.key === "Enter" || e.key === " ")
          ) {
            e.preventDefault();
            e.stopPropagation();
            select(Number(key));
            setSlot(null);
            warn("");
          }
        }}
      >
        <ReactFlow
          onInit={(rf) => {
            rf.setViewport({ ...framing(board.current.clientWidth), y: 58 });
          }}
          nodes={nodes}
          edges={edges}
          nodeTypes={nodeTypes}
          edgeTypes={edgeTypes}
          minZoom={0.25}
          maxZoom={1.65}
          deleteKeyCode={null}
          nodesConnectable={!readOnly}
          edgesFocusable={false}
          onNodesChange={(changes) => {
            const moves = changes.filter(
              (c) => c.type === "position" && c.dragging,
            );
            if (moves.length)
              position(
                applyNodeChanges(moves, nodes).filter((x) => x.dragging),
              );
          }}
          onNodeDrag={(_, node) => setOver(target(node.position.y))}
          onNodeDragStop={(_, node) => {
            position([]);
            setOver(null);
            move(+node.id, target(node.position.y));
          }}
          onNodeClick={(_, node) => {
            if (+node.id < n) {
              select(+node.id);
              warn("");
              setSlot(null);
            }
          }}
          onPaneClick={() => {
            select(null);
            setSlot(null);
            warn("");
          }}
          onConnectStart={(_, c) => {
            link(+c.nodeId);
            warn("");
          }}
          onConnectEnd={(_, s) => {
            link(null);
            if (!s.isValid)
              warn(
                "Drop the No connector on the right side of a later step or End.",
              );
          }}
          isValidConnection={valid}
          onConnect={(c) => {
            if (valid(c))
              commit({
                ...g,
                actions: actions.map((a, i) =>
                  i === +c.source ? { ...a, ifFalse: +c.target } : a,
                ),
              });
          }}
        >
          <Background gap={20} size={1.3} color="var(--dots)" />
          <Controls
            showInteractive={false}
            fitViewOptions={{ padding: 0.18 }}
          />
        </ReactFlow>
        <div className="fs-history">
          <button
            title="Undo"
            disabled={!undo.current.length}
            onClick={() => history(undo, redo)}
          >
            <Undo2 size={16} />
          </button>
          <button
            title="Redo"
            disabled={!redo.current.length}
            onClick={() => history(redo, undo)}
          >
            <Redo2 size={16} />
          </button>
        </div>
        <div className="fs-count">
          {n} {n === 1 ? "action" : "actions"}
        </div>
      </div>
      <aside>
        <div className="fs-heading">
          {selected !== null ? (
            <button onClick={() => insert(n)} title="Action library">
              <ChevronLeft size={18} />
            </button>
          ) : (
            <SlidersHorizontal size={17} />
          )}
          <strong>
            {selected === null
              ? "Actions"
              : selected === -1
                ? "Trigger settings"
                : "Step " + (selected + 1)}
          </strong>
        </div>
        {warning && <div role="alert">{warning}</div>}
        {selected !== null ? (
          <>
            <Config
              {...{
                definition: g,
                data,
                templates,
                index: selected,
                commit,
                move,
                readOnly,
              }}
              remove={(from) => mutate({ from })}
            />
            <button className="fs-done" onClick={() => insert(n)}>
              <Check size={16} />
              Done
            </button>
          </>
        ) : readOnly ? (
          <p>Archived · Select a step to inspect it.</p>
        ) : (
          <>
            <p>
              {slot != null && slot < n
                ? "Choose an action to insert at step " + (slot + 1) + "."
                : "Drag onto the canvas or click to add. Drag a step up or down to reorder."}
            </p>
            <div className="fs-search">
              <Search size={16} />
              <input
                aria-label="Search actions"
                placeholder="Search actions"
                value={query}
                onChange={(e) => search(e.target.value)}
              />
            </div>
            <div className="fs-list">
              {selectable.map(({ id }) => (
                <button
                  key={id}
                  onPointerDown={(e) => {
                    if (!e.isPrimary || e.button !== 0) return;
                    suppressClick.current = false;
                    drag.current = {
                      x: e.clientX,
                      y: e.clientY,
                      pointer: e.pointerId,
                    };
                    e.currentTarget.setPointerCapture(e.pointerId);
                  }}
                  onPointerMove={(e) => {
                    const start = drag.current;
                    if (start?.pointer !== e.pointerId) return;
                    if (
                      !start.moved &&
                      Math.hypot(e.clientX - start.x, e.clientY - start.y) < 6
                    )
                      return;
                    start.moved = true;
                    showGhost({ id, x: e.clientX, y: e.clientY });
                    setOver(inside(e) ? indexAt(e) : null);
                  }}
                  onPointerUp={(e) => {
                    if (drag.current?.pointer !== e.pointerId) return;
                    suppressClick.current = !!drag.current.moved;
                    clearDrag();
                    if (suppressClick.current && inside(e)) add(id, indexAt(e));
                  }}
                  onPointerCancel={clearDrag}
                  onLostPointerCapture={clearDrag}
                  onClick={(e) => {
                    if (e.detail === 0 || !suppressClick.current)
                      add(id, slot ?? n);
                  }}
                >
                  <Badge type={id} />
                  {kinds[id][1]}
                  <GripVertical size={15} />
                </button>
              ))}
              {!selectable.length && <p>No actions found.</p>}
            </div>
          </>
        )}
      </aside>
    </div>
  );
}
export function mountStudio(container, props) {
  const root = createRoot(container);
  root.render(
    <ReactFlowProvider>
      <Studio {...props} />
    </ReactFlowProvider>,
  );
  return () => root.unmount();
}

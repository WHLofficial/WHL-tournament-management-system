import { useMemo, useState } from "react";
import { api } from "../api";
import { Modal } from "./Modal";
import type { QualifierShape } from "../../worker/lib/qualifier";

// GET /qualifier 的 slots 与 PUT 的 slots 同形；worker 侧字段名是 homeEntryId/awayEntryId，
// 这里额外兼容 home/away，避免 GET 侧实现用短名时弹层读不出已有落位。
export type QualifierSlotRow = {
  tree?: number | null;
  slot?: number | null;
  leg?: number | null;
  homeEntryId?: number | null;
  awayEntryId?: number | null;
  home?: number | null;
  away?: number | null;
};

export type QualifierTeam = { id: number; name: string };

type SlotValue = { home: string; away: string }; // home=""/id；away=""/"bye"/id

const homeOf = (row: QualifierSlotRow): number | null =>
  row.homeEntryId ?? row.home ?? null;
const awayOf = (row: QualifierSlotRow): number | null =>
  row.awayEntryId ?? row.away ?? null;

function initialValues(
  shape: QualifierShape,
  slots: QualifierSlotRow[]
): Record<string, SlotValue> {
  const values: Record<string, SlotValue> = {};
  for (const tree of shape.trees) {
    for (let slot = 1; slot <= tree.slotsRound1; slot++) {
      const key = `${tree.tree}:${slot}`;
      // 只认首轮、非第二回合的行；legs=2 时首轮有两行，取任意一行的落位即可
      const row = slots.find(
        (s) =>
          s.tree === tree.tree &&
          s.slot === slot &&
          (s.leg === null || s.leg === undefined || s.leg === 1)
      );
      const home = row ? homeOf(row) : null;
      const away = row ? awayOf(row) : null;
      values[key] = {
        home: home == null ? "" : String(home),
        away: home == null ? "" : away == null ? "bye" : String(away),
      };
    }
  }
  return values;
}

// 资格赛落位：Q 棵树、每棵 slotsRound1 个首轮槽位；每槽主/客两个下拉，
// 客队可选「轮空」；同一支队全局只能出现一次，全部槽位填满才能保存。
export default function QualifierPlacementDialog({
  tid,
  stageId,
  shape,
  slots,
  roster,
  onClose,
  onSaved,
}: {
  tid: number;
  stageId: number;
  shape: QualifierShape;
  slots: QualifierSlotRow[];
  roster: QualifierTeam[];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [values, setValues] = useState<Record<string, SlotValue>>(() =>
    initialValues(shape, slots)
  );
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // 已占用队：主队/客队里所有具体的 entry id（轮空不算）
  const used = useMemo(() => {
    const set = new Set<string>();
    for (const value of Object.values(values)) {
      if (value.home) set.add(value.home);
      if (value.away && value.away !== "bye") set.add(value.away);
    }
    return set;
  }, [values]);

  const keys = shape.trees.flatMap((tree) =>
    Array.from({ length: tree.slotsRound1 }, (_, i) => ({
      tree: tree.tree,
      slot: i + 1,
      key: `${tree.tree}:${i + 1}`,
    }))
  );
  const complete = keys.every(
    ({ key }) => Boolean(values[key]?.home) && Boolean(values[key]?.away)
  );

  const setSlot = (key: string, side: "home" | "away", value: string) => {
    setValues((prev) => ({ ...prev, [key]: { ...prev[key], [side]: value } }));
  };

  const optionDisabled = (value: string, current: string) =>
    current !== value && used.has(value);

  const save = async () => {
    if (!complete || saving) return;
    setSaving(true);
    setErr(null);
    try {
      const payload = shape.trees.flatMap((tree) =>
        Array.from({ length: tree.slotsRound1 }, (_, i) => {
          const value = values[`${tree.tree}:${i + 1}`];
          return {
            tree: tree.tree,
            slot: i + 1,
            homeEntryId: Number(value.home),
            awayEntryId: value.away === "bye" ? null : Number(value.away),
          };
        })
      );
      await api(`/api/admin/tournaments/${tid}/stages/${stageId}/qualifier`, {
        method: "PUT",
        body: { slots: payload },
      });
      onSaved();
      onClose();
    } catch (e) {
      setErr(e instanceof Error ? e.message : "保存落位失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      labelledBy="qualifier-placement-title"
      layerClassName="modal-backdrop"
      layerStyle={{
        position: "fixed",
        inset: 0,
        zIndex: 50,
        background: "rgba(10, 61, 36, 0.34)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: 24,
      }}
      dialogClassName="card qualifier-dialog"
      dialogStyle={{
        width: "min(760px, 100%)",
        maxHeight: "calc(100vh - 48px)",
        overflow: "auto",
      }}
      closeOnEsc
      onRequestClose={() => {
        if (!saving) onClose();
      }}
    >
        <h3 id="qualifier-placement-title">资格赛落位</h3>
        <p className="muted">
          每棵树的首轮槽位要一次填满；客队选「轮空」表示该队首轮轮空。同一支队只能出现一次。
        </p>
        {shape.trees.map((tree) => (
          <fieldset key={tree.tree} className="qualifier-dialog-tree">
            <legend>
              第 {tree.tree} 棵树（{tree.size} 队）
            </legend>
            {Array.from({ length: tree.slotsRound1 }, (_, i) => {
              const slot = i + 1;
              const key = `${tree.tree}:${slot}`;
              const value = values[key];
              return (
                <div className="qualifier-slot" key={key}>
                  <span className="qualifier-slot-label">第 {slot} 场</span>
                  <select
                    aria-label={`第 ${tree.tree} 棵树第 ${slot} 场主队`}
                    value={value.home}
                    onChange={(e) => setSlot(key, "home", e.target.value)}
                  >
                    <option value="">主队…</option>
                    {roster.map((team) => (
                      <option
                        key={team.id}
                        value={String(team.id)}
                        disabled={optionDisabled(String(team.id), value.home)}
                      >
                        {team.name}
                      </option>
                    ))}
                  </select>
                  <span className="muted">vs</span>
                  <select
                    aria-label={`第 ${tree.tree} 棵树第 ${slot} 场客队`}
                    value={value.away}
                    onChange={(e) => setSlot(key, "away", e.target.value)}
                  >
                    <option value="">客队…</option>
                    <option value="bye">轮空</option>
                    {roster.map((team) => (
                      <option
                        key={team.id}
                        value={String(team.id)}
                        disabled={optionDisabled(String(team.id), value.away)}
                      >
                        {team.name}
                      </option>
                    ))}
                  </select>
                </div>
              );
            })}
          </fieldset>
        ))}
        {err && <p className="error">{err}</p>}
        <div className="add-stage-row">
          <button className="btn" onClick={save} disabled={!complete || saving}>
            保存落位
          </button>
          <button className="btn" onClick={onClose} disabled={saving}>
            取消
          </button>
        </div>
    </Modal>
  );
}

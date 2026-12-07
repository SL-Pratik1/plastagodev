/**
 * The photo checklist's rules, read ONE way everywhere (M4.5).
 *
 * The checklist arrives as data — `RequiredPhoto[]` — and three places have to
 * agree on what "done" means: the driver's Photos screen, the Complete button
 * on the job, and the invoicing hold that keeps a job without its evidence from
 * being billed blind. Each used to filter on `required` for itself, so a new
 * kind of rule would have had to be taught to all three, and the first one
 * missed would disagree with the others in front of a driver or a customer.
 *
 * ── The two kinds of rule ─────────────────────────────────────────────────
 * A slot with `required: true` must be filled on its own. Slots that share a
 * non-null `oneOfGroup` must be filled by AT LEAST ONE of them — the client's
 * "site closed photo or cars still on-site photo, not both" (7 Dec). A driver
 * who closed the site takes Site closed; one who could not takes Cars on site
 * instead, and nobody is asked for a meaningless second shot to get past the
 * guard.
 *
 * ⚠️ Grouped slots carry `required: false` on purpose. A phone build older than
 * `oneOfGroup` only reads `required`, and must never be stopped from finishing
 * a job by a rule it cannot see. Those builds simply do not enforce the group.
 *
 * ⚠️ "Filled" means the bytes reached storage. Callers pass the slot keys of
 * UPLOADED photos only — a record is written before any byte arrives, and
 * counting it once put a green tick on evidence that never left the phone.
 */

/** What this module needs from a checklist slot — `RequiredPhoto` satisfies it. */
export interface PhotoRuleSlot {
  readonly key: string;
  readonly label: string;
  readonly required: boolean;
  /**
   * Optional HERE, though always present on the wire: a job a phone saved
   * before the field existed is still read from its offline copy, and a
   * missing group must mean "no group", not a crash.
   */
  readonly oneOfGroup?: string | null | undefined;
}

/** One rule the photos taken so far do not meet yet. */
export type UnmetPhotoRule =
  | {
      readonly kind: 'slot';
      /** The slot's key. */
      readonly key: string;
      /** The slot's own label, e.g. "Pile before". */
      readonly label: string;
      /** Just the one slot — present so every rule can be read the same way. */
      readonly slotKeys: readonly string[];
    }
  | {
      readonly kind: 'one-of';
      /** The shared `oneOfGroup`, e.g. "leaving-site". */
      readonly key: string;
      /** Every member's label joined with "or", e.g. "Site closed or Cars on site". */
      readonly label: string;
      /** The slots, any one of which meets the rule — in checklist order. */
      readonly slotKeys: readonly string[];
    };

/**
 * Which photo rules are still unmet, in checklist order.
 *
 * A group is listed once, where its first slot sits, however many slots it
 * has. An empty result means every rule is met. Pure: no I/O, no clock.
 *
 * @param slots           the checklist, as sent in `requiredPhotos[]`
 * @param filledSlotKeys  the `slot` of every photo whose bytes reached storage
 */
export function unmetPhotoRules(
  slots: readonly PhotoRuleSlot[],
  filledSlotKeys: Iterable<string>,
): UnmetPhotoRule[] {
  const filled = new Set(filledSlotKeys);
  const unmet: UnmetPhotoRule[] = [];
  const groupsSeen = new Set<string>();

  for (const slot of slots) {
    if (slot.required && !filled.has(slot.key)) {
      unmet.push({ kind: 'slot', key: slot.key, label: slot.label, slotKeys: [slot.key] });
    }

    const group = slot.oneOfGroup ?? null;
    if (group === null || groupsSeen.has(group)) continue;
    groupsSeen.add(group);

    const members = slotsInGroup(slots, group);
    if (members.some((member) => filled.has(member.key))) continue;

    unmet.push({
      kind: 'one-of',
      key: group,
      label: joinWithOr(members.map((member) => member.label)),
      slotKeys: members.map((member) => member.key),
    });
  }

  return unmet;
}

/**
 * Every slot sharing `group`, in checklist order. For the screens that draw a
 * group together — "one of these two" — rather than slot by slot.
 */
export function slotsInGroup<Slot extends PhotoRuleSlot>(
  slots: readonly Slot[],
  group: string,
): Slot[] {
  return slots.filter((slot) => (slot.oneOfGroup ?? null) === group);
}

/** "A", "A or B", "A, B or C" — the way a person would say it. */
function joinWithOr(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? '';
  return `${labels.slice(0, -1).join(', ')} or ${labels[labels.length - 1] ?? ''}`;
}

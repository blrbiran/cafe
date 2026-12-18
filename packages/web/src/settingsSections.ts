import type { Dict } from "./i18n.ts";

/**
 * #310: the Settings drawer's table of contents and its sections come from this ONE list, so they
 * cannot drift apart (round 57 had two sections without an entry and the entries in another order).
 * Order here is reading order: groups by task, sections inside a group.
 */

type Label = { [K in keyof Dict]: Dict[K] extends string ? K : never }[keyof Dict];

export type SettingsGroupId = "machine" | "agents" | "routing" | "network" | "status";

export const SETTINGS_GROUPS: ReadonlyArray<{ id: SettingsGroupId; label: Label; readOnly?: boolean }> = [
  { id: "machine", label: "settingsGroupMachine" },
  { id: "agents", label: "settingsGroupAgents" },
  { id: "routing", label: "settingsGroupRouting" },
  { id: "network", label: "settingsGroupNetwork" },
  // Shows state only; nothing in this group changes a setting.
  { id: "status", label: "settingsGroupStatus", readOnly: true },
];

export const SETTINGS_SECTIONS = [
  { id: "settings-this-machine", label: "settingsNameTitle", group: "machine" },
  { id: "settings-this-browser", label: "settingsBrowserTitle", group: "machine" },
  { id: "settings-network", label: "settingsNetwork", group: "machine" },
  { id: "encrypted-access", label: "secTitle", group: "machine" },
  { id: "settings-agents", label: "settingsAgents", group: "agents" },
  { id: "settings-baristas", label: "settingsBaristas", group: "agents" },
  { id: "settings-barista-start", label: "settingsStartBarista", group: "agents" },
  { id: "settings-routing", label: "settingsRouting", group: "routing" },
  { id: "settings-machines", label: "settingsMachines", group: "network" },
  { id: "settings-join", label: "settingsJoinTitle", group: "network" },
  { id: "settings-connection", label: "settingsConnection", group: "network" },
  { id: "settings-health", label: "settingsHealth", group: "status" },
  { id: "settings-pending", label: "settingsPending", group: "status" },
  { id: "settings-update", label: "settingsUpdate", group: "status" },
] as const satisfies ReadonlyArray<{ id: string; label: Label; group: SettingsGroupId }>;

export type SettingsSectionId = (typeof SETTINGS_SECTIONS)[number]["id"];

/** The groups that have at least one shown section, each with its shown sections, in reading order. */
export function settingsLayout(shown: (id: SettingsSectionId) => boolean) {
  return SETTINGS_GROUPS.map((g) => ({ ...g, sections: SETTINGS_SECTIONS.filter((s) => s.group === g.id && shown(s.id)) })).filter((g) => g.sections.length > 0);
}

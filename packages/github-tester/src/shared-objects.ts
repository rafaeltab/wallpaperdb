import type { Actor, Label, User } from '@wallpaperdb/github-sdk';
import type { LabelSettings, UserSettings } from './contract.js';

export interface StoredLabel extends Required<LabelSettings> {
  readonly name: string;
  readonly createdAt: string;
  updatedAt: string;
}

/** The users and labels of the repository, which issues and pull requests show the same way. */
export interface SharedObjects {
  setLabel(name: string, settings: LabelSettings): void;
  setUser(login: string, settings: UserSettings): void;
  /** The label by that name, which is created when the repository has none. */
  labelNamed(name: string): StoredLabel;
  label(stored: StoredLabel): Label;
  actor(login: string): Actor;
  user(login: string): User;
}

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

/** How GitHub renders a title and a body of plain text. */
export const rendered = {
  title: escapeHtml,
  body: (text: string) => (text === '' ? '' : `<p dir="auto">${escapeHtml(text)}</p>`),
};

export function createSharedObjects(
  owner: string,
  repository: string,
  now: () => string
): SharedObjects {
  const labels = new Map<string, StoredLabel>();
  const users = new Map<string, Required<UserSettings>>();

  function labelNamed(name: string): StoredLabel {
    const known = labels.get(name);
    if (known) return known;
    const created = {
      name,
      color: 'ededed',
      description: null,
      isDefault: false,
      createdAt: now(),
      updatedAt: now(),
    };
    labels.set(name, created);
    return created;
  }

  function actor(login: string): Actor {
    return {
      __typename: 'User',
      avatarUrl: `https://avatars.githubusercontent.com/${login}`,
      id: `U_${login}`,
      login,
      resourcePath: `/${login}`,
      url: `https://github.com/${login}`,
    };
  }

  return {
    setLabel(name, settings) {
      Object.assign(labelNamed(name), settings, { updatedAt: now() });
    },
    setUser(login, settings) {
      users.set(login, { name: null, ...users.get(login), ...settings });
    },
    labelNamed,
    label({ name, ...described }) {
      const path = `/${owner}/${repository}/labels/${encodeURIComponent(name)}`;
      return {
        ...described,
        id: `LA_${name}`,
        name,
        resourcePath: path,
        url: `https://github.com${path}`,
      };
    },
    actor,
    user: (login) => ({ ...actor(login), name: users.get(login)?.name ?? null }),
  };
}

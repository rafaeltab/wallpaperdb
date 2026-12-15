import { createHash } from 'node:crypto';
import type {
  Issue,
  ListedProjectItem,
  Project,
  ProjectField,
  ProjectFieldValue,
  ProjectItem,
  ProjectReference,
  PullRequest,
} from '@wallpaperdb/github-sdk';
import type { ProjectChanges } from './contract.js';
import type { SharedObjects } from './shared-objects.js';

export type IssueProjectItem = Omit<ProjectItem, 'fieldValues'> & {
  readonly fieldValues: Readonly<Record<string, ProjectFieldValue>>;
};

export type IssueContent = Omit<Issue, 'projectItems'>;

export interface ProjectState {
  read(): Project;
  update(changes: ProjectChanges): void;
  addItem(number: number): string;
  setFieldValue(number: number, field: string, option: string | null): void;
  archiveItem(number: number): void;
  restoreItem(number: number): void;
  items(): readonly ListedProjectItem[];
  itemsOf(issue: IssueContent): IssueProjectItem[];
}

export interface ProjectSurroundings {
  readonly shared: SharedObjects;
  issue(number: number): Issue | null;
  pullRequest(number: number): PullRequest | null;
}

/** A value as the Project holds it, which is always of a field the Project has. */
type HeldValue = ProjectFieldValue & { readonly field: NonNullable<ProjectFieldValue['field']> };
type Option = Extract<
  ProjectField,
  { __typename: 'ProjectV2SingleSelectField' }
>['options'][number];
type FieldType = ProjectField['dataType'];

interface StoredField {
  readonly name: string;
  readonly dataType: FieldType;
  readonly databaseId: number;
  readonly createdAt: string;
  /** `null` for a field that is not a single select. */
  options: Option[] | null;
}

function isSingleSelect(field: StoredField): field is StoredField & { options: Option[] } {
  return field.options !== null;
}

interface StoredChoice {
  readonly optionId: string;
  readonly sequence: number;
  readonly createdAt: string;
  updatedAt: string;
}

interface StoredItem {
  readonly number: number;
  /** The simulated repository never loses an issue or a pull request, so this always finds one. */
  content(): Issue | PullRequest;
  readonly sequence: number;
  readonly createdAt: string;
  updatedAt: string;
  archived: boolean;
  /** The option chosen for each single-select field, by the name of the field. */
  readonly choices: Map<string, StoredChoice>;
}

/** GitHub allows a Project this many fields, so an item's field values fit one answer. */
const mostFields = 50;

/** The fields GitHub gives a new Project, in its order. */
const builtInFields: readonly (readonly [string, FieldType])[] = [
  ['Title', 'TITLE'],
  ['Assignees', 'ASSIGNEES'],
  ['Status', 'SINGLE_SELECT'],
  ['Labels', 'LABELS'],
  ['Linked pull requests', 'LINKED_PULL_REQUESTS'],
  ['Milestone', 'MILESTONE'],
  ['Repository', 'REPOSITORY'],
  ['Reviewers', 'REVIEWERS'],
  ['Parent issue', 'PARENT_ISSUE'],
  ['Sub-issues progress', 'SUB_ISSUES_PROGRESS'],
  ['Created', 'CREATED'],
  ['Updated', 'UPDATED'],
  ['Closed', 'CLOSED'],
];

const optionId = (field: string, option: string) =>
  createHash('sha1').update(`${field}/${option}`).digest('hex').slice(0, 8);

function newOption(field: string, name: string, described: Partial<Option> = {}): Option {
  return {
    color: 'GRAY',
    description: '',
    descriptionHTML: described.description ?? '',
    id: optionId(field, name),
    name,
    nameHTML: name,
    ...described,
  };
}

/** The options GitHub gives the Status field of a new Project. */
const statusOptions = () => [
  newOption('Status', 'Todo', { color: 'GREEN', description: "This item hasn't been started" }),
  newOption('Status', 'In Progress', {
    color: 'YELLOW',
    description: 'This is actively being worked on',
  }),
  newOption('Status', 'Done', { color: 'PURPLE', description: 'This has been completed' }),
];

export function createProjectState(
  { owner, number: projectNumber }: ProjectReference,
  repository: { readonly id: string; readonly nameWithOwner: string },
  now: () => string,
  { shared, issue, pullRequest }: ProjectSurroundings
): ProjectState {
  const createdAt = now();
  const path = `/users/${owner}/projects/${projectNumber}`;
  const id = `PVT_${owner}_${projectNumber}`;
  let updatedAt = createdAt;
  let closedAt: string | null = null;
  let described: Required<ProjectChanges> = {
    closed: false,
    public: false,
    readme: null,
    shortDescription: null,
    template: false,
    title: `Project ${projectNumber}`,
    viewerCanClose: true,
    viewerCanReopen: true,
    viewerCanUpdate: true,
  };
  const fields: StoredField[] = builtInFields.map(([name, dataType], index) => ({
    name,
    dataType,
    databaseId: index + 1,
    createdAt,
    options: name === 'Status' ? statusOptions() : null,
  }));
  const items = new Map<number, StoredItem>();
  let sequence = 0;

  const typeOf = ({ options }: StoredField) =>
    options === null ? 'ProjectV2Field' : 'ProjectV2SingleSelectField';
  const fieldId = (field: StoredField) =>
    `${field.options === null ? 'PVTF' : 'PVTSSF'}_${field.databaseId}`;

  function reference(field: StoredField) {
    return {
      __typename: typeOf(field),
      dataType: field.dataType,
      id: fieldId(field),
      name: field.name,
    };
  }

  function definition(field: StoredField): ProjectField {
    const common = {
      createdAt: field.createdAt,
      dataType: field.dataType,
      databaseId: field.databaseId,
      id: fieldId(field),
      isIssueField: false,
      name: field.name,
      updatedAt: field.createdAt,
    };
    return field.options === null
      ? { __typename: 'ProjectV2Field', ...common }
      : { __typename: 'ProjectV2SingleSelectField', ...common, options: field.options };
  }

  const fieldNamed = (name: string) => fields.find((field) => field.name === name);
  const builtIn = (name: string) => {
    const field = fieldNamed(name);
    if (!field) throw new RangeError(`The Project has no built-in field ${name}.`);
    return reference(field);
  };

  function singleSelect(name: string): StoredField & { options: Option[] } {
    const known = fieldNamed(name);
    if (known && isSingleSelect(known)) return known;
    if (known) {
      throw new RangeError(`The Project field ${name} is not a single-select field.`);
    }
    if (fields.length >= mostFields) {
      throw new RangeError(`GitHub allows a Project ${mostFields} fields.`);
    }
    const created = {
      name,
      dataType: 'SINGLE_SELECT' as const,
      databaseId: fields.length + 1,
      createdAt: now(),
      options: [],
    };
    fields.push(created);
    return created;
  }

  function existing(number: number): StoredItem {
    const item = items.get(number);
    if (!item) throw new RangeError(`The simulated Project has no item for #${number}.`);
    return item;
  }

  function change(number: number, apply: (item: StoredItem) => void): void {
    const item = existing(number);
    apply(item);
    item.updatedAt = now();
    updatedAt = now();
  }

  const itemId = ({ number }: StoredItem) => `PVTI_${number}`;

  /** The kinds of value GitHub lists before an item's title, each only when the item has one. */
  function contentValues(content: {
    readonly assignees?: readonly unknown[];
    readonly labels: readonly unknown[];
    readonly closedByPullRequestsReferences?: readonly unknown[];
  }): HeldValue[] {
    const held = (list: readonly unknown[] | undefined) => (list?.length ?? 0) > 0;
    return [
      ...(held(content.assignees)
        ? [{ __typename: 'ProjectV2ItemFieldUserValue', field: builtIn('Assignees') }]
        : []),
      { __typename: 'ProjectV2ItemFieldRepositoryValue', field: builtIn('Repository') },
      ...(held(content.labels)
        ? [{ __typename: 'ProjectV2ItemFieldLabelValue', field: builtIn('Labels') }]
        : []),
      ...(held(content.closedByPullRequestsReferences)
        ? [
            {
              __typename: 'ProjectV2ItemFieldPullRequestValue',
              field: builtIn('Linked pull requests'),
            },
          ]
        : []),
    ];
  }

  function choiceValues(item: StoredItem): HeldValue[] {
    return fields.flatMap((field) => {
      const choice = item.choices.get(field.name);
      const option = field.options?.find((candidate) => candidate.id === choice?.optionId);
      if (!choice || !option) return [];
      const { id: chosen, ...shown } = option;
      return [
        {
          __typename: 'ProjectV2ItemFieldSingleSelectValue' as const,
          ...shown,
          createdAt: choice.createdAt,
          databaseId: choice.sequence,
          field: reference(field),
          id: `PVTFSV_${choice.sequence}`,
          optionId: chosen,
          updatedAt: choice.updatedAt,
        },
      ];
    });
  }

  function fieldValues(
    item: StoredItem,
    content: Parameters<typeof contentValues>[0] & { readonly title: string }
  ): HeldValue[] {
    return [
      ...contentValues(content),
      {
        __typename: 'ProjectV2ItemFieldTextValue',
        createdAt: item.createdAt,
        databaseId: item.sequence,
        field: builtIn('Title'),
        id: `PVTFTV_${item.sequence}`,
        text: content.title,
        updatedAt: item.createdAt,
      },
      ...choiceValues(item),
    ];
  }

  function itemFields(item: StoredItem) {
    return {
      createdAt: item.createdAt,
      fullDatabaseId: String(item.sequence),
      id: itemId(item),
      isArchived: item.archived,
      updatedAt: item.updatedAt,
    };
  }

  function listed(item: StoredItem): ListedProjectItem {
    const found = item.content();
    const content = {
      id: found.id,
      number: found.number,
      repository,
      title: found.title,
      updatedAt: found.updatedAt,
      url: found.url,
    };
    return {
      ...itemFields(item),
      content:
        'reviews' in found
          ? { __typename: 'PullRequest', ...content, state: found.state }
          : { __typename: 'Issue', ...content, state: found.state },
      creator: shared.actor(owner),
      fieldValues: fieldValues(item, found),
      type: 'reviews' in found ? 'PULL_REQUEST' : 'ISSUE',
    };
  }

  function read(): Project {
    return {
      ...described,
      closedAt,
      createdAt,
      creator: shared.actor(owner),
      fields: fields.map(definition),
      fullDatabaseId: String(projectNumber),
      id,
      items: { totalCount: [...items.values()].filter(({ archived }) => !archived).length },
      number: projectNumber,
      owner: { __typename: 'User', id: `U_${owner}`, login: owner },
      resourcePath: path,
      updatedAt,
      url: `https://github.com${path}`,
    };
  }

  return {
    read,
    update(changes) {
      const next = { ...described, ...structuredClone(changes) };
      if (next.closed !== described.closed) closedAt = next.closed ? now() : null;
      described = next;
      updatedAt = now();
    },
    addItem(number) {
      const known = items.get(number);
      if (known) return itemId(known);
      const read = issue(number) ? issue : pullRequest;
      if (!read(number)) throw new RangeError(`The simulated repository has no #${number}.`);
      sequence += 1;
      const item = {
        number,
        content: () => {
          const content = read(number);
          if (!content) throw new RangeError(`The simulated repository has no #${number}.`);
          return content;
        },
        sequence,
        createdAt: now(),
        updatedAt: now(),
        archived: false,
        choices: new Map<string, StoredChoice>(),
      };
      items.set(number, item);
      updatedAt = now();
      return itemId(item);
    },
    setFieldValue(number, name, option) {
      existing(number);
      const field = singleSelect(name);
      change(number, (item) => {
        if (option === null) return void item.choices.delete(name);
        if (!field.options.some((candidate) => candidate.name === option)) {
          field.options.push(newOption(name, option));
        }
        const earlier = item.choices.get(name);
        if (!earlier) sequence += 1;
        item.choices.set(name, {
          optionId: optionId(name, option),
          sequence: earlier?.sequence ?? sequence,
          createdAt: earlier?.createdAt ?? now(),
          updatedAt: now(),
        });
      });
    },
    archiveItem: (number) =>
      change(number, (item) => {
        item.archived = true;
      }),
    restoreItem: (number) =>
      change(number, (item) => {
        item.archived = false;
      }),
    items: () => [...items.values()].map(listed),
    itemsOf(content) {
      const item = items.get(content.number);
      if (!item) return [];
      const { closed, title, url } = read();
      const values = fieldValues(item, content);
      return [
        {
          ...itemFields(item),
          fieldValues: Object.fromEntries(values.map((value) => [value.field.name, value])),
          project: {
            closed,
            id,
            number: projectNumber,
            owner: { __typename: 'User', id: `U_${owner}`, login: owner },
            title,
            url,
          },
          type: 'ISSUE',
        },
      ];
    },
  };
}

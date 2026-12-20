import { z } from 'zod';
import { count } from '../objects/scalars.js';

const fieldSelection = `field {
      ... on ProjectV2FieldCommon {
        __typename
        dataType
        id
        name
      }
    }`;

/**
 * Every member of the union has a `field`, but a union has no field to select it from, so each
 * kind whose contents are not read selects it for itself.
 */
const otherKinds = [
  'ProjectV2ItemFieldLabelValue',
  'ProjectV2ItemFieldMilestoneValue',
  'ProjectV2ItemFieldPullRequestValue',
  'ProjectV2ItemFieldRepositoryValue',
  'ProjectV2ItemFieldReviewerValue',
  'ProjectV2ItemFieldUserValue',
];

export const fieldValueFragment = `fragment ProjectItemFieldValueFields on ProjectV2ItemFieldValue {
  __typename
  ... on ProjectV2ItemFieldValueCommon {
    createdAt
    databaseId
    ${fieldSelection}
    id
    updatedAt
  }
  ... on ProjectV2ItemFieldDateValue {
    date
  }
  ... on ProjectV2ItemFieldIterationValue {
    duration
    iterationId
    startDate
    title
    titleHTML
  }
  ... on ProjectV2ItemFieldNumberValue {
    number
  }
  ... on ProjectV2ItemFieldSingleSelectValue {
    color
    description
    descriptionHTML
    name
    nameHTML
    optionId
  }
  ... on ProjectV2ItemFieldTextValue {
    text
  }
${otherKinds.map((kind) => `  ... on ${kind} {\n    ${fieldSelection}\n  }`).join('\n')}
}`;

export const projectFieldType = z.enum([
  'ASSIGNEES',
  'LINKED_PULL_REQUESTS',
  'REVIEWERS',
  'LABELS',
  'MILESTONE',
  'REPOSITORY',
  'TITLE',
  'TEXT',
  'SINGLE_SELECT',
  'MULTI_SELECT',
  'NUMBER',
  'DATE',
  'ITERATION',
  'TRACKS',
  'TRACKED_BY',
  'ISSUE_TYPE',
  'PARENT_ISSUE',
  'SUB_ISSUES_PROGRESS',
  'CREATED',
  'UPDATED',
  'CLOSED',
]);

export const singleSelectColor = z.enum([
  'GRAY',
  'BLUE',
  'GREEN',
  'YELLOW',
  'ORANGE',
  'RED',
  'PINK',
  'PURPLE',
]);

const fieldReference = z.object({
  __typename: z.string(),
  dataType: projectFieldType,
  id: z.string(),
  name: z.string(),
});

const fieldValueCommon = {
  createdAt: z.string(),
  databaseId: count.nullable(),
  field: fieldReference,
  id: z.string(),
  updatedAt: z.string(),
};

const readFieldValue = z.discriminatedUnion('__typename', [
  z.object({
    __typename: z.literal('ProjectV2ItemFieldDateValue'),
    ...fieldValueCommon,
    date: z.string().nullable(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldIterationValue'),
    ...fieldValueCommon,
    duration: count,
    iterationId: z.string(),
    startDate: z.string(),
    title: z.string(),
    titleHTML: z.string(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldNumberValue'),
    ...fieldValueCommon,
    number: z.number().nullable(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldSingleSelectValue'),
    ...fieldValueCommon,
    color: singleSelectColor,
    description: z.string().nullable(),
    descriptionHTML: z.string().nullable(),
    name: z.string().nullable(),
    nameHTML: z.string().nullable(),
    optionId: z.string().nullable(),
  }),
  z.object({
    __typename: z.literal('ProjectV2ItemFieldTextValue'),
    ...fieldValueCommon,
    text: z.string().nullable(),
  }),
]);

const readFieldValueKinds = new Set<unknown>(readFieldValue.optionsMap.keys());

const otherFieldValue = z
  .object({ __typename: z.string(), field: fieldReference.nullish() })
  .refine(({ __typename }) => !readFieldValueKinds.has(__typename))
  .transform(({ __typename, field }) => ({ __typename, field: field ?? null }));

export const fieldValue = z.union([readFieldValue, otherFieldValue]);

export type ProjectFieldValue = z.infer<typeof fieldValue>;

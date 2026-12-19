/** The Projects (ProjectV2) part of the GraphQL schema the model can answer. */
export const projectSchema = `
  enum ProjectV2FieldType {
    ASSIGNEES LINKED_PULL_REQUESTS REVIEWERS LABELS MILESTONE REPOSITORY TITLE TEXT SINGLE_SELECT
    MULTI_SELECT NUMBER DATE ITERATION TRACKS TRACKED_BY ISSUE_TYPE PARENT_ISSUE
    SUB_ISSUES_PROGRESS CREATED UPDATED CLOSED
  }
  enum ProjectV2ItemType { ISSUE PULL_REQUEST DRAFT_ISSUE REDACTED }
  enum ProjectV2SingleSelectFieldOptionColor { GRAY BLUE GREEN YELLOW ORANGE RED PINK PURPLE }

  interface ProjectV2Owner {
    id: ID!
  }

  type ProjectV2 implements Node {
    closed: Boolean!
    id: ID!
    number: Int!
    owner: ProjectV2Owner!
    title: String!
    url: URI!
  }

  interface ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  type ProjectV2Field implements ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  type ProjectV2IterationField implements ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  type ProjectV2SingleSelectField implements ProjectV2FieldCommon {
    dataType: ProjectV2FieldType!
    id: ID!
    name: String!
  }

  union ProjectV2FieldConfiguration =
    | ProjectV2Field
    | ProjectV2IterationField
    | ProjectV2SingleSelectField

  type ProjectV2ItemFieldDateValue {
    createdAt: DateTime!
    databaseId: Int
    date: Date
    field: ProjectV2FieldConfiguration!
    id: ID!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldIterationValue {
    createdAt: DateTime!
    databaseId: Int
    duration: Int!
    field: ProjectV2FieldConfiguration!
    id: ID!
    iterationId: String!
    startDate: Date!
    title: String!
    titleHTML: String!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldNumberValue {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    number: Float
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldSingleSelectValue {
    color: ProjectV2SingleSelectFieldOptionColor!
    createdAt: DateTime!
    databaseId: Int
    description: String
    descriptionHTML: String
    field: ProjectV2FieldConfiguration!
    id: ID!
    name: String
    nameHTML: String
    optionId: String
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldTextValue {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    text: String
    updatedAt: DateTime!
  }

  union ProjectV2ItemFieldValue =
    | ProjectV2ItemFieldDateValue
    | ProjectV2ItemFieldIterationValue
    | ProjectV2ItemFieldNumberValue
    | ProjectV2ItemFieldSingleSelectValue
    | ProjectV2ItemFieldTextValue

  type ProjectV2Item implements Node {
    createdAt: DateTime!
    fieldValueByName(name: String!): ProjectV2ItemFieldValue
    fullDatabaseId: BigInt
    id: ID!
    isArchived: Boolean!
    project: ProjectV2!
    type: ProjectV2ItemType!
    updatedAt: DateTime!
  }

  type ProjectV2ItemConnection {
    nodes: [ProjectV2Item]
    pageInfo: PageInfo!
  }
`;

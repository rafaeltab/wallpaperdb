/** The Projects (ProjectV2) part of the GraphQL schema the model can answer. */
export const projectSchema = `
  enum ProjectV2FieldType {
    ASSIGNEES LINKED_PULL_REQUESTS REVIEWERS LABELS MILESTONE REPOSITORY TITLE TEXT SINGLE_SELECT
    MULTI_SELECT NUMBER DATE ITERATION TRACKS TRACKED_BY ISSUE_TYPE PARENT_ISSUE
    SUB_ISSUES_PROGRESS CREATED UPDATED CLOSED
  }
  enum ProjectV2ItemArchivedState { ARCHIVED NOT_ARCHIVED }
  enum ProjectV2ItemType { ISSUE PULL_REQUEST DRAFT_ISSUE REDACTED }
  enum ProjectV2SingleSelectFieldOptionColor { GRAY BLUE GREEN YELLOW ORANGE RED PINK PURPLE }

  interface ProjectV2Owner {
    id: ID!
    projectV2(number: Int!): ProjectV2
  }

  type ProjectV2 implements Node {
    closed: Boolean!
    closedAt: DateTime
    createdAt: DateTime!
    creator: Actor
    fields(first: Int): ProjectV2FieldConfigurationConnection!
    fullDatabaseId: BigInt
    id: ID!
    items(
      first: Int
      after: String
      query: String
      archivedStates: [ProjectV2ItemArchivedState!]
    ): ProjectV2ItemConnection!
    number: Int!
    owner: ProjectV2Owner!
    public: Boolean!
    readme: String
    resourcePath: URI!
    shortDescription: String
    template: Boolean!
    title: String!
    updatedAt: DateTime!
    url: URI!
    viewerCanClose: Boolean!
    viewerCanReopen: Boolean!
    viewerCanUpdate: Boolean!
  }

  interface ProjectV2FieldCommon {
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    updatedAt: DateTime!
  }

  type ProjectV2Field implements ProjectV2FieldCommon {
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    updatedAt: DateTime!
  }

  type ProjectV2IterationFieldIteration {
    duration: Int!
    id: String!
    startDate: Date!
    title: String!
    titleHTML: String!
  }

  type ProjectV2IterationFieldConfiguration {
    completedIterations: [ProjectV2IterationFieldIteration!]!
    duration: Int!
    iterations: [ProjectV2IterationFieldIteration!]!
    startDay: Int!
  }

  type ProjectV2IterationField implements ProjectV2FieldCommon {
    configuration: ProjectV2IterationFieldConfiguration!
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    updatedAt: DateTime!
  }

  type ProjectV2SingleSelectFieldOption {
    color: ProjectV2SingleSelectFieldOptionColor!
    description: String!
    descriptionHTML: String!
    id: String!
    name: String!
    nameHTML: String!
  }

  type ProjectV2SingleSelectField implements ProjectV2FieldCommon {
    createdAt: DateTime!
    dataType: ProjectV2FieldType!
    databaseId: Int
    id: ID!
    isIssueField: Boolean!
    name: String!
    options: [ProjectV2SingleSelectFieldOption!]!
    updatedAt: DateTime!
  }

  union ProjectV2FieldConfiguration =
    | ProjectV2Field
    | ProjectV2IterationField
    | ProjectV2SingleSelectField

  type ProjectV2FieldConfigurationConnection {
    nodes: [ProjectV2FieldConfiguration]
    pageInfo: PageInfo!
  }

  interface ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldDateValue implements ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    date: Date
    field: ProjectV2FieldConfiguration!
    id: ID!
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldIterationValue implements ProjectV2ItemFieldValueCommon {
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

  type ProjectV2ItemFieldNumberValue implements ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    number: Float
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldSingleSelectValue implements ProjectV2ItemFieldValueCommon {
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

  type ProjectV2ItemFieldTextValue implements ProjectV2ItemFieldValueCommon {
    createdAt: DateTime!
    databaseId: Int
    field: ProjectV2FieldConfiguration!
    id: ID!
    text: String
    updatedAt: DateTime!
  }

  type ProjectV2ItemFieldLabelValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldMilestoneValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldPullRequestValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldRepositoryValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldReviewerValue {
    field: ProjectV2FieldConfiguration!
  }

  type ProjectV2ItemFieldUserValue {
    field: ProjectV2FieldConfiguration!
  }

  union ProjectV2ItemFieldValue =
    | ProjectV2ItemFieldDateValue
    | ProjectV2ItemFieldIterationValue
    | ProjectV2ItemFieldLabelValue
    | ProjectV2ItemFieldMilestoneValue
    | ProjectV2ItemFieldNumberValue
    | ProjectV2ItemFieldPullRequestValue
    | ProjectV2ItemFieldRepositoryValue
    | ProjectV2ItemFieldReviewerValue
    | ProjectV2ItemFieldSingleSelectValue
    | ProjectV2ItemFieldTextValue
    | ProjectV2ItemFieldUserValue

  type ProjectV2ItemFieldValueConnection {
    nodes: [ProjectV2ItemFieldValue]
    pageInfo: PageInfo!
  }

  type DraftIssue implements Node {
    body: String!
    bodyHTML: HTML!
    bodyText: String!
    createdAt: DateTime!
    creator: Actor
    id: ID!
    title: String!
    updatedAt: DateTime!
  }

  union ProjectV2ItemContent = DraftIssue | Issue | PullRequest

  type ProjectV2Item implements Node {
    content: ProjectV2ItemContent
    createdAt: DateTime!
    creator: Actor
    fieldValueByName(name: String!): ProjectV2ItemFieldValue
    fieldValues(first: Int): ProjectV2ItemFieldValueConnection!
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
    totalCount: Int!
  }
`;

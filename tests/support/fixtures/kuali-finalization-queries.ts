export const SAVE_QUERY = `mutation submitDocumentV2($documentId: ID!, $data: JSON, $actionId: ID!, $status: String, $comment: String, $timeZone: String, $overriddenFields: [String!]) {
  submitDocumentV2(
    id: $documentId
    data: $data
    actionId: $actionId
    status: $status
    comment: $comment
    timeZone: $timeZone
    overriddenFields: $overriddenFields
  ) {
    id
    status
    label
    documentSetId
    validations {
      formKeys
      label
      message
      __typename
    }
    query {
      viewer {
        id
        actionCount
        __typename
      }
      myDrafts(args: {skip: 0, limit: 1}) {
        totalCount
        __typename
      }
      __typename
    }
    __typename
  }
}`;
export const ACTION_LIST_QUERY = `query OldActions($args: ActionConnectionInput!) {
  actions: actionsConnection(args: $args) {
    totalCount
    edges {
      node {
        id
        type
        createdAt
        display
        details
        handlerUrl
        __typename
      }
      __typename
    }
    __typename
  }
}`;

// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = 'technique/example-based';

export const functionalDetailTests = {
  tags: ['scope/detail', 'boundary/unit', 'type/functional', examples],
};

// A listening HTTP server on the loopback interface participates in these calls.
export const drivenAdapterIntegrationTests = {
  tags: ['scope/driven-adapter', 'boundary/integration', 'type/contract', examples],
};

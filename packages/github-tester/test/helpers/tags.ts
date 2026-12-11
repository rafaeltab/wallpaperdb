// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = 'technique/example-based';

export const functionalDetailTests = {
  tags: ['scope/detail', 'boundary/unit', 'type/functional', examples],
};

// The SDK driver answers from memory, so these tests involve no infrastructure.
export const drivenAdapterUnitTests = {
  tags: ['scope/driven-adapter', 'boundary/unit', 'type/contract', examples],
};

// The HTTP driver's listening server on the loopback interface participates in these tests.
export const drivenAdapterIntegrationTests = {
  tags: ['scope/driven-adapter', 'boundary/integration', 'type/contract', examples],
};

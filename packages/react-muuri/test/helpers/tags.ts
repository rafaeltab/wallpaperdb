// Test classifications from TESTING_GLOSSARY.md; package scripts select tests by these tags.
const examples = 'technique/example-based';

export const componentTests = {
  tags: ['scope/component', 'boundary/unit', 'type/functional', examples],
};

export const functionalDetailTests = {
  tags: ['scope/detail', 'boundary/unit', 'type/functional', examples],
};

export const regressionPropertyTests = {
  tags: [
    'scope/component',
    'boundary/unit',
    'type/functional',
    'purpose/regression',
    'technique/property-based',
  ],
};

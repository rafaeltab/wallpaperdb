# HTML report

Use the single temporary HTML file, CDN libraries and card content specified in [the review workflow](SKILL.md). Keep the report static apart from Mermaid rendering. Put the repository name, date and visual legend above the candidates. Use solid boxes for modules, dashed lines for seams, red arrows for leakage and thick dark boxes for deep modules.

Give each candidate an anchored `article` with a short title. Colour strength badges emerald for Strong, amber for Worth exploring and slate for Speculative. Add the dependency category: in-process, local-substitutable, ports & adapters or mock. Set file paths in small monospace type. Give the problem and solution one sentence each. List concrete gains in bullets of up to six words. Flag any ADR conflict in an amber callout.

Put labelled before and after views side by side, about 320px tall. Choose the drawing to suit the change. Use Mermaid for call graphs or sequences, CSS bands for collapsed layers, rectangles to compare interface with implementation, or nested boxes to show calls becoming internal. Use inline SVG for arrows or relationships Mermaid lays out poorly. Vary patterns across candidates. Give schematic labels small uppercase lettering with extra spacing.

Leave generous whitespace and use one accent alongside warning and leakage colours. Use the project's domain terms and the design skill's precise vocabulary, including locality and leverage. Finish with one larger recommendation card naming the candidate, one sentence explaining why, and an anchor link back to its card.

import { Schema } from "prosemirror-model";

// Minimal schema for v1 editing: paragraphs of text with bold/italic marks.
export const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*" },
    text: {},
  },
  marks: {
    strong: {},
    em: {},
  },
});

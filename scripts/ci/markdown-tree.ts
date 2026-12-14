import { fromMarkdown } from "mdast-util-from-markdown";
import { gfmFromMarkdown } from "mdast-util-gfm";
import { toString } from "mdast-util-to-string";
import { gfm } from "micromark-extension-gfm";

export function markdownBlocks(source: string) {
  const tree = fromMarkdown(source, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] });
  return tree.children.map(node => ({
    node,
    text: toString(node),
    standalone: node.type === "paragraph" && node.children.length === 1 && node.children[0].type === "text"
      && node.position?.start.line === node.position?.end.line,
  }));
}

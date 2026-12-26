import { hash } from "node:crypto";
import { z } from "zod";
import { createRestoreFenceIndex } from "./readonly-authority-snapshot.js";

export const sha = (input: string) => hash("sha256", input);
const summary = z.strictObject({
  leaves: z.number().int().positive(), prefix: z.string().max(64), digest: z.string().length(64),
  protected: z.boolean(), proof: z.string().length(64).optional(),
});
const summaries = z.array(summary).min(2).max(16);
export type Node = Readonly<z.infer<typeof summary> & { children?: readonly Node[] }>;
type Index = ReturnType<typeof createRestoreFenceIndex>;

export class FencePaths {
  #index: Index | undefined;

  dispose() {
    const index = this.#index;
    this.#index = undefined;
    index?.dispose();
  }

  promote(node: Node): Node {
    if (!node.children) return node;
    this.#index ??= createRestoreFenceIndex();
    return this.store(node.prefix, node.children.map(child => this.promote(child)));
  }

  private children(node: Node): readonly Node[] {
    if (node.children) return node.children;
    const encoded = this.#index?.readPath(node.prefix);
    if (typeof encoded !== "string" || sha(encoded) !== node.proof) throw new Error("restore-fence-path-invalid");
    return summaries.parse(JSON.parse(encoded));
  }

  private store(prefix: string, children: Node[]): Node {
    children.sort((a, b) => a.prefix < b.prefix ? -1 : 1);
    const digest = sha("branch:" + children.map(child => child.digest).join(""));
    const leaves = children.reduce((sum, child) => sum + child.leaves, 0);
    const node = { prefix, digest, leaves, protected: children.some(child => child.protected) };
    if (!this.#index) return { ...node, children };
    const encoded = JSON.stringify(children);
    this.#index.writePath(prefix, encoded);
    return { ...node, proof: sha(encoded) };
  }

  replace(root: Node | undefined, path: string, leaf: Node | undefined, ordered = false): Node | undefined {
    if (!root || root.prefix === path) return leaf;
    if (!path.startsWith(root.prefix)) {
      if (!leaf) return root;
      let split = 0;
      while (root.prefix[split] === path[split]) split++;
      return this.store(path.slice(0, split), [ordered ? closeBranch(root) : root, leaf]);
    }
    const depth = root.prefix.length;
    const prior = this.children(root);
    const child = prior.find(item => item.prefix[depth] === path[depth]);
    const updated = this.replace(child, path, leaf, ordered);
    const children = prior.filter(item => item !== child);
    if (ordered && !child) {
      const last = children.pop();
      if (last) children.push(closeBranch(last));
    }
    if (updated) children.push(updated);
    if (children.length >= 2) return this.store(root.prefix, children);
    this.#index?.deletePath(root.prefix);
    return children[0];
  }
}

function closeBranch({ prefix, digest, leaves, protected: retained }: Node): Node {
  return { prefix, digest, leaves, protected: retained };
}

import type { OpenApiDocument } from './types.js';

/**
 * Where the heading of an SDK class comes from: a tag of the spec, or text
 * that this repo owns.
 */
export type MountDoc =
  | {
      /**
       * The name of a spec tag, as the spec writes it. The class uses the
       * description and the docs link of this tag.
       */
      tag: string;
    }
  | {
      /**
       * The heading of the class. Use this only when no spec tag describes
       * the whole class.
       */
      description: string;
      /** The API reference page of the class. Use a page that exists. */
      docsUrl?: string;
    };

/**
 * The heading of each SDK class that has no spec tag with its name.
 *
 * `mountRules` put the operations of two or more spec tags on one SDK class.
 * The class then has a name that this repo makes, and the spec has no tag
 * with that name: `Connect` holds the tags `workos-connect`, `applications`
 * and `application.client-secrets`. The emitters take the heading of a class
 * from the tag that has the name of the class. They do not take it from the
 * first operation of the class, because that operation changes when a tag
 * moves. Without an entry here, such a class gets a generic heading
 * ("API accessor for Connect.").
 *
 * Add an entry when a mount rule makes a new class from two or more tags.
 * `scripts/__tests__/mount-docs.spec.mjs` fails when such a class has no
 * heading, and when an entry names a tag or a class that the spec no longer
 * has.
 *
 * A class that has a spec tag with its name needs no entry: `Pipes` has the
 * tag `pipes`.
 */
export const mountDocs: Record<string, MountDoc> = {
  Agents: { tag: 'agents.blueprints' },
  Connect: { tag: 'workos-connect' },
  DirectorySync: { tag: 'directories' },
  OrganizationMembership: { tag: 'user-management.organization-membership' },
  UserManagement: {
    description: 'Manage users, authentication, and sessions.',
    docsUrl: 'https://workos.com/docs/reference/authkit',
  },
};

/** A top-level `tags[]` entry of the spec, read without trust in its shape. */
interface SpecTag {
  name?: unknown;
  description?: unknown;
  externalDocs?: unknown;
}

/**
 * Add one top-level tag to the spec for each entry of `mountDocs`, with the
 * name of the SDK class. oagen lists the tags of the spec in `ApiSpec.tags`,
 * and the emitters find the heading of a class there.
 *
 * - An entry with `tag` copies the description and the docs link of that
 *   spec tag. When the spec has no such tag, the entry is skipped with a
 *   warning, and the class gets a generic heading.
 * - An entry with `description` gives the text, and `docsUrl` gives the
 *   docs link when the entry has one.
 * - A class that already has a tag with its exact name keeps that tag. Thus
 *   a second call adds nothing.
 *
 * The function changes `spec` and returns it, as `transformSpec` does.
 */
export function addMountDocTags(
  spec: OpenApiDocument,
  docs: Record<string, MountDoc> = mountDocs,
): OpenApiDocument {
  const declared: SpecTag[] = Array.isArray(spec.tags) ? (spec.tags as SpecTag[]) : [];
  const named = (name: string): SpecTag | undefined => declared.find((tag) => tag?.name === name);

  const added: SpecTag[] = [];
  for (const [mountTarget, doc] of Object.entries(docs)) {
    if (named(mountTarget)) continue;
    if ('description' in doc) {
      added.push({
        name: mountTarget,
        description: doc.description,
        ...(doc.docsUrl !== undefined ? { externalDocs: { url: doc.docsUrl } } : {}),
      });
      continue;
    }
    const source = named(doc.tag);
    if (!source) {
      console.warn(
        `[policy] mountDocs: the spec has no tag "${doc.tag}" for the SDK class ${mountTarget}. ` +
          'The class gets a generic heading. Update src/policy/mount-docs.ts.',
      );
      continue;
    }
    added.push({
      name: mountTarget,
      ...(source.description !== undefined ? { description: source.description } : {}),
      ...(source.externalDocs !== undefined ? { externalDocs: source.externalDocs } : {}),
    });
  }

  if (added.length > 0) spec.tags = [...declared, ...added];
  return spec;
}

import { and, asc, desc, eq, inArray, like } from "drizzle-orm";

import {
  type HashedFile,
  DuplicateError,
  notFound,
  type PropertyType,
  PROPERTY_TYPE,
} from "@repo-services/core";
import type { ContentStore } from "@repo-services/storage";

import type { Db } from "./client";
import {
  packageBlobs,
  packageFiles,
  packageProperties,
  packageVersions,
  packages,
} from "./schema";

export type PackageRow = typeof packages.$inferSelect;
export type VersionRow = typeof packageVersions.$inferSelect;
export type FileRow = typeof packageFiles.$inferSelect;
export type BlobRow = typeof packageBlobs.$inferSelect;
export type PropertyRow = typeof packageProperties.$inferSelect;

export interface VersionFile {
  file: FileRow;
  blob: BlobRow;
}

export interface CreateVersionParams {
  owner: string;
  type: string;
  name: string;
  version: string;
  metadata?: unknown;
  isInternal?: boolean;
  file: {
    name: string;
    hashed: HashedFile;
    isLead?: boolean;
  };
  versionProperties?: Record<string, string | string[]>;
  packageProperties?: Record<string, string>;
}

export interface CreateVersionResult {
  package: PackageRow;
  version: VersionRow;
  file: FileRow;
  blob: BlobRow;
}

const timestamp = () => new Date();

export class PackageStore {
  constructor(
    readonly db: Db,
    readonly content: ContentStore,
  ) {}

  getPackage(owner: string, type: string, name: string): PackageRow | undefined {
    return this.db
      .select()
      .from(packages)
      .where(
        and(
          eq(packages.owner, owner),
          eq(packages.type, type),
          eq(packages.lowerName, name.toLowerCase()),
        ),
      )
      .get();
  }

  getPackageById(id: number): PackageRow | undefined {
    return this.db.select().from(packages).where(eq(packages.id, id)).get();
  }

  listPackages(owner: string, type: string, nameLike?: string): PackageRow[] {
    const filters = [eq(packages.owner, owner), eq(packages.type, type)];
    if (nameLike) filters.push(like(packages.lowerName, `%${nameLike.toLowerCase()}%`));
    return this.db
      .select()
      .from(packages)
      .where(and(...filters))
      .orderBy(asc(packages.name))
      .all();
  }

  ensurePackage(
    owner: string,
    type: string,
    name: string,
    properties: Record<string, string> = {},
  ): PackageRow {
    const existing = this.getPackage(owner, type, name);
    if (existing) return existing;

    try {
      const row = this.db
        .insert(packages)
        .values({ owner, type, name, lowerName: name.toLowerCase(), createdAt: timestamp() })
        .returning()
        .get();

      for (const [key, value] of Object.entries(properties)) {
        this.insertProperty(PROPERTY_TYPE.package, row.id, key, value);
      }
      return row;
    } catch (error) {
      const raced = this.getPackage(owner, type, name);
      if (raced) return raced;
      throw error;
    }
  }

  getVersions(
    packageId: number,
    options: { includeInternal?: boolean; order?: "asc" | "desc" } = {},
  ): VersionRow[] {
    const filters = [eq(packageVersions.packageId, packageId)];
    if (!options.includeInternal) filters.push(eq(packageVersions.isInternal, false));

    return this.db
      .select()
      .from(packageVersions)
      .where(and(...filters))
      .orderBy(options.order === "desc" ? desc(packageVersions.createdAt) : asc(packageVersions.createdAt))
      .all();
  }

  getVersion(packageId: number, version: string): VersionRow | undefined {
    return this.db
      .select()
      .from(packageVersions)
      .where(
        and(
          eq(packageVersions.packageId, packageId),
          eq(packageVersions.lowerVersion, version.toLowerCase()),
        ),
      )
      .get();
  }

  getVersionById(id: number): VersionRow | undefined {
    return this.db.select().from(packageVersions).where(eq(packageVersions.id, id)).get();
  }

  getVersionByName(
    owner: string,
    type: string,
    name: string,
    version: string,
  ): VersionRow | undefined {
    const pkg = this.getPackage(owner, type, name);
    if (!pkg) return undefined;
    return this.getVersion(pkg.id, version);
  }

  getVersionsByName(owner: string, type: string, name: string): VersionRow[] {
    const pkg = this.getPackage(owner, type, name);
    if (!pkg) return [];
    return this.getVersions(pkg.id);
  }

  async createVersion(params: CreateVersionParams): Promise<CreateVersionResult> {
    const pkg = this.ensurePackage(params.owner, params.type, params.name, params.packageProperties);

    if (this.getVersion(pkg.id, params.version)) {
      throw new DuplicateError(`package version already exists: ${params.version}`);
    }

    const blob = await this.saveBlob(params.file.hashed);

    try {
      const row = this.db.transaction(() => {
        const version = this.db
          .insert(packageVersions)
          .values({
            packageId: pkg.id,
            version: params.version,
            lowerVersion: params.version.toLowerCase(),
            metadataJson: JSON.stringify(params.metadata ?? null),
            isInternal: params.isInternal ?? false,
            createdAt: timestamp(),
          })
          .returning()
          .get();

        const file = this.db
          .insert(packageFiles)
          .values({
            versionId: version.id,
            blobId: blob.id,
            name: params.file.name,
            lowerName: params.file.name.toLowerCase(),
            isLead: params.file.isLead ?? true,
            createdAt: timestamp(),
          })
          .returning()
          .get();

        for (const [name, value] of Object.entries(params.versionProperties ?? {})) {
          for (const item of Array.isArray(value) ? value : [value]) {
            this.insertProperty(PROPERTY_TYPE.version, version.id, name, item);
          }
        }

        return { version, file };
      });

      return { package: pkg, version: row.version, file: row.file, blob };
    } catch (error) {
      if (error instanceof Error && /UNIQUE|constraint/i.test(error.message)) {
        throw new DuplicateError(`package version already exists: ${params.version}`);
      }
      throw error;
    }
  }

  async createOrAddFile(
    params: Omit<CreateVersionParams, "file"> & {
      file: CreateVersionParams["file"];
      overwriteExistingFile?: boolean;
    },
  ): Promise<CreateVersionResult | { package: PackageRow; version: VersionRow; file: FileRow; blob: BlobRow }> {
    const pkg = this.ensurePackage(params.owner, params.type, params.name, params.packageProperties);
    const existing = this.getVersion(pkg.id, params.version);

    if (existing) {
      const blob = await this.saveBlob(params.file.hashed);
      const file = this.addFileToVersion(existing.id, {
        name: params.file.name,
        blobId: blob.id,
        isLead: params.file.isLead,
        overwrite: params.overwriteExistingFile,
      });
      return { package: pkg, version: existing, file, blob };
    }

    return this.createVersion(params);
  }

  async addFileToExistingVersion(
    params: Omit<CreateVersionParams, "file" | "metadata" | "versionProperties" | "packageProperties"> & {
      version: string;
      file: CreateVersionParams["file"];
      overwriteExistingFile?: boolean;
    },
  ): Promise<{ package: PackageRow; version: VersionRow; file: FileRow; blob: BlobRow }> {
    const pkg = this.getPackage(params.owner, params.type, params.name);
    if (!pkg) throw notFound("package not found");
    const version = this.getVersion(pkg.id, params.version);
    if (!version) throw notFound("package version not found");

    const blob = await this.saveBlob(params.file.hashed);
    const file = this.addFileToVersion(version.id, {
      name: params.file.name,
      blobId: blob.id,
      isLead: params.file.isLead,
      overwrite: params.overwriteExistingFile,
    });

    return { package: pkg, version, file, blob };
  }

  addFileToVersion(
    versionId: number,
    params: {
      name: string;
      blobId: number;
      isLead?: boolean;
      overwrite?: boolean;
    },
  ): FileRow {
    const existing = this.getFile(versionId, params.name);
    if (existing && !params.overwrite) {
      throw new DuplicateError(`package file already exists: ${params.name}`);
    }

    if (existing) {
      this.db
        .update(packageFiles)
        .set({ blobId: params.blobId, isLead: params.isLead ?? existing.file.isLead })
        .where(eq(packageFiles.id, existing.file.id))
        .run();
      return { ...existing.file, blobId: params.blobId, isLead: params.isLead ?? existing.file.isLead };
    }

    return this.db
      .insert(packageFiles)
      .values({
        versionId,
        blobId: params.blobId,
        name: params.name,
        lowerName: params.name.toLowerCase(),
        isLead: params.isLead ?? true,
        createdAt: timestamp(),
      })
      .returning()
      .get();
  }

  async saveBlob(hashed: HashedFile): Promise<BlobRow> {
    const existing = this.getBlobBySha256(hashed.sha256);
    if (existing) {
      await hashed.dispose();
      return existing;
    }

    await this.content.putFileFrom(hashed.path, hashed.sha256);

    try {
      return this.db
        .insert(packageBlobs)
        .values({
          size: hashed.size,
          hashSha256: hashed.digests.sha256,
          hashSha512: hashed.digests.sha512,
          hashSha1: hashed.digests.sha1,
          hashMd5: hashed.digests.md5,
          createdAt: timestamp(),
        })
        .returning()
        .get();
    } catch (error) {
      const raced = this.getBlobBySha256(hashed.sha256);
      if (raced) return raced;
      throw error;
    }
  }

  getBlobById(id: number): BlobRow | undefined {
    return this.db.select().from(packageBlobs).where(eq(packageBlobs.id, id)).get();
  }

  getBlobBySha256(sha256: string): BlobRow | undefined {
    return this.db.select().from(packageBlobs).where(eq(packageBlobs.hashSha256, sha256)).get();
  }

  getFiles(versionId: number): VersionFile[] {
    return this.db
      .select({ file: packageFiles, blob: packageBlobs })
      .from(packageFiles)
      .innerJoin(packageBlobs, eq(packageFiles.blobId, packageBlobs.id))
      .where(eq(packageFiles.versionId, versionId))
      .all();
  }

  getFile(versionId: number, name: string): VersionFile | undefined {
    return this.db
      .select({ file: packageFiles, blob: packageBlobs })
      .from(packageFiles)
      .innerJoin(packageBlobs, eq(packageFiles.blobId, packageBlobs.id))
      .where(
        and(
          eq(packageFiles.versionId, versionId),
          eq(packageFiles.lowerName, name.toLowerCase()),
        ),
      )
      .get();
  }

  findVersionsByFileName(owner: string, type: string, filename: string): VersionRow[] {
    return this.db
      .select({ version: packageVersions })
      .from(packageFiles)
      .innerJoin(packageVersions, eq(packageFiles.versionId, packageVersions.id))
      .innerJoin(packages, eq(packageVersions.packageId, packages.id))
      .where(
        and(
          eq(packages.owner, owner),
          eq(packages.type, type),
          eq(packageFiles.lowerName, filename.toLowerCase()),
        ),
      )
      .all()
      .map((row) => row.version);
  }

  findVersionsByProperty(owner: string, type: string, name: string, value: string): VersionRow[] {
    return this.db
      .select({ version: packageVersions })
      .from(packageProperties)
      .innerJoin(packageVersions, eq(packageProperties.refId, packageVersions.id))
      .innerJoin(packages, eq(packageVersions.packageId, packages.id))
      .where(
        and(
          eq(packages.owner, owner),
          eq(packages.type, type),
          eq(packageProperties.scope, PROPERTY_TYPE.version),
          eq(packageProperties.name, name),
          eq(packageProperties.value, value),
        ),
      )
      .all()
      .map((row) => row.version);
  }

  updateVersionMetadata(versionId: number, metadata: unknown): void {
    this.db
      .update(packageVersions)
      .set({ metadataJson: JSON.stringify(metadata ?? null) })
      .where(eq(packageVersions.id, versionId))
      .run();
  }

  deleteVersion(versionId: number): void {
    this.db.transaction(() => {
      const fileIds = this.db
        .select({ id: packageFiles.id })
        .from(packageFiles)
        .where(eq(packageFiles.versionId, versionId))
        .all()
        .map((row) => row.id);

      if (fileIds.length > 0) {
        this.db
          .delete(packageProperties)
          .where(
            and(eq(packageProperties.scope, PROPERTY_TYPE.file), inArray(packageProperties.refId, fileIds)),
          )
          .run();
      }

      this.db
        .delete(packageProperties)
        .where(
          and(eq(packageProperties.scope, PROPERTY_TYPE.version), eq(packageProperties.refId, versionId)),
        )
        .run();
      this.db.delete(packageFiles).where(eq(packageFiles.versionId, versionId)).run();
      this.db.delete(packageVersions).where(eq(packageVersions.id, versionId)).run();
    });
  }

  deletePackage(packageId: number): void {
    const versions = this.db
      .select({ id: packageVersions.id })
      .from(packageVersions)
      .where(eq(packageVersions.packageId, packageId))
      .all();

    for (const version of versions) this.deleteVersion(version.id);

    this.db
      .delete(packageProperties)
      .where(
        and(eq(packageProperties.scope, PROPERTY_TYPE.package), eq(packageProperties.refId, packageId)),
      )
      .run();
    this.db.delete(packages).where(eq(packages.id, packageId)).run();
  }

  deleteFile(fileId: number): void {
    this.db.transaction(() => {
      this.db
        .delete(packageProperties)
        .where(
          and(eq(packageProperties.scope, PROPERTY_TYPE.file), eq(packageProperties.refId, fileId)),
        )
        .run();
      this.db.delete(packageFiles).where(eq(packageFiles.id, fileId)).run();
    });
  }

  getProperties(scope: PropertyType, refId: number, name?: string): PropertyRow[] {
    const filters = [eq(packageProperties.scope, scope), eq(packageProperties.refId, refId)];
    if (name !== undefined) filters.push(eq(packageProperties.name, name));
    return this.db
      .select()
      .from(packageProperties)
      .where(and(...filters))
      .all();
  }

  getProperty(scope: PropertyType, refId: number, name: string): string | undefined {
    return this.getProperties(scope, refId, name)[0]?.value;
  }

  getPropertiesMap(scope: PropertyType, refId: number): Record<string, string> {
    const result: Record<string, string> = {};
    for (const property of this.getProperties(scope, refId)) result[property.name] = property.value;
    return result;
  }

  insertProperty(scope: PropertyType, refId: number, name: string, value: string): PropertyRow {
    return this.db
      .insert(packageProperties)
      .values({ scope, refId, name, value })
      .returning()
      .get();
  }

  setProperty(scope: PropertyType, refId: number, name: string, value: string): void {
    this.db.transaction(() => {
      this.db
        .delete(packageProperties)
        .where(
          and(
            eq(packageProperties.scope, scope),
            eq(packageProperties.refId, refId),
            eq(packageProperties.name, name),
          ),
        )
        .run();
      this.insertProperty(scope, refId, name, value);
    });
  }

  deleteProperties(scope: PropertyType, refId: number, name?: string): void {
    const filters = [eq(packageProperties.scope, scope), eq(packageProperties.refId, refId)];
    if (name !== undefined) filters.push(eq(packageProperties.name, name));
    this.db.delete(packageProperties).where(and(...filters)).run();
  }

  replaceVersionTag(packageId: number, tagName: string, versionId: number | null, value: string): void {
    const versionIds = this.db
      .select({ id: packageVersions.id })
      .from(packageVersions)
      .where(eq(packageVersions.packageId, packageId))
      .all()
      .map((row) => row.id);

    this.db.transaction(() => {
      if (versionIds.length > 0) {
        this.db
          .delete(packageProperties)
          .where(
            and(
              eq(packageProperties.scope, PROPERTY_TYPE.version),
              eq(packageProperties.name, tagName),
              inArray(packageProperties.refId, versionIds),
            ),
          )
          .run();
      }
      if (versionId !== null) {
        this.insertProperty(PROPERTY_TYPE.version, versionId, tagName, value);
      }
    });
  }

  getVersionByTag(packageId: number, tagName: string, value: string): VersionRow | undefined {
    return this.db
      .select({ version: packageVersions })
      .from(packageProperties)
      .innerJoin(packageVersions, eq(packageProperties.refId, packageVersions.id))
      .where(
        and(
          eq(packageProperties.scope, PROPERTY_TYPE.version),
          eq(packageProperties.name, tagName),
          eq(packageProperties.value, value),
          eq(packageVersions.packageId, packageId),
        ),
      )
      .get()?.version;
  }

  ensureInternalVersion(owner: string, type: string, name: string, version: string): VersionRow {
    const pkg = this.ensurePackage(owner, type, name, {
      ...(type === "container" ? { "container.repository": `${owner.toLowerCase()}/${name.toLowerCase()}` } : {}),
    });

    const existing = this.getVersion(pkg.id, version);
    if (existing) return existing;

    try {
      return this.db
        .insert(packageVersions)
        .values({
          packageId: pkg.id,
          version,
          lowerVersion: version.toLowerCase(),
          metadataJson: "null",
          isInternal: true,
          createdAt: timestamp(),
        })
        .returning()
        .get();
    } catch (error) {
      const raced = this.getVersion(pkg.id, version);
      if (raced) return raced;
      throw error;
    }
  }
}

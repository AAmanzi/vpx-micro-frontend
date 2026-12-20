import fs from 'fs';
import os from 'os';
import path from 'path';

import { resolveUserPath } from './path';

const ensureDestinationDirectory = (destinationPath: string): void => {
  const resolvedDestinationPath = resolveUserPath(destinationPath);
  const directoryPath = path.dirname(resolvedDestinationPath);

  if (!fs.existsSync(directoryPath)) {
    throw new Error(`Destination directory does not exist: ${directoryPath}`);
  }

  const stat = fs.statSync(directoryPath);
  if (!stat.isDirectory()) {
    throw new Error(`Destination path is not a directory: ${directoryPath}`);
  }
};

const IGNORABLE_DIRECTORY_ENTRIES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
]);

export const ensureSourceFile = (sourcePath: string): void => {
  const resolvedSourcePath = resolveUserPath(sourcePath);

  if (!fs.existsSync(resolvedSourcePath)) {
    throw new Error(`Source file does not exist: ${resolvedSourcePath}`);
  }

  const stat = fs.statSync(resolvedSourcePath);
  if (!stat.isFile()) {
    throw new Error(`Source path is not a file: ${resolvedSourcePath}`);
  }
};

export const copyFile = (sourcePath: string, destinationPath: string): void => {
  const resolvedSourcePath = resolveUserPath(sourcePath);
  const resolvedDestinationPath = resolveUserPath(destinationPath);

  ensureSourceFile(sourcePath);
  ensureDestinationDirectory(destinationPath);
  fs.copyFileSync(resolvedSourcePath, resolvedDestinationPath);
};

export const copyFileIfExists = (
  sourcePath: string,
  destinationPath: string,
): boolean => {
  const resolvedSourcePath = resolveUserPath(sourcePath);

  try {
    fs.statSync(resolvedSourcePath);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return false;
    }

    throw error;
  }

  copyFile(sourcePath, destinationPath);
  return true;
};

export const copyFileExclusive = (
  sourcePath: string,
  destinationPath: string,
): void => {
  const resolvedSourcePath = resolveUserPath(sourcePath);
  const resolvedDestinationPath = resolveUserPath(destinationPath);

  ensureSourceFile(sourcePath);
  ensureDestinationDirectory(destinationPath);
  fs.copyFileSync(
    resolvedSourcePath,
    resolvedDestinationPath,
    fs.constants.COPYFILE_EXCL,
  );
};

export const moveFile = (sourcePath: string, destinationPath: string): void => {
  const resolvedSourcePath = resolveUserPath(sourcePath);
  const resolvedDestinationPath = resolveUserPath(destinationPath);

  ensureDestinationDirectory(destinationPath);

  try {
    fs.renameSync(resolvedSourcePath, resolvedDestinationPath);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    if (error?.code !== 'EXDEV') {
      throw error;
    }

    fs.copyFileSync(resolvedSourcePath, resolvedDestinationPath);
    fs.unlinkSync(resolvedSourcePath);
  }
};

export const deleteFile = (sourcePath: string): void => {
  const resolvedSourcePath = resolveUserPath(sourcePath);

  try {
    const stat = fs.statSync(resolvedSourcePath);

    if (!stat.isFile()) {
      throw new Error(`Source path is not a file: ${resolvedSourcePath}`);
    }

    fs.unlinkSync(resolvedSourcePath);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    if (error?.code === 'ENOENT') {
      return;
    }

    throw error;
  }
};

export const removeEmptyParentDirectories = (
  sourcePath: string,
  preserveIniFiles = false,
): void => {
  let currentDirectory = path.dirname(resolveUserPath(sourcePath));
  const homeDirectory = path.resolve(os.homedir());

  // TODO: refactor to not use constant condition
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const resolvedCurrentDirectory = path.resolve(currentDirectory);
    const parentDirectory = path.dirname(resolvedCurrentDirectory);

    if (
      resolvedCurrentDirectory === parentDirectory ||
      resolvedCurrentDirectory === homeDirectory
    ) {
      return;
    }

    try {
      const stat = fs.statSync(resolvedCurrentDirectory);

      if (!stat.isDirectory()) {
        return;
      }

      const entries = fs.readdirSync(resolvedCurrentDirectory);
      const isIgnorable = (entry: string) =>
        IGNORABLE_DIRECTORY_ENTRIES.has(entry) &&
        !(preserveIniFiles && path.extname(entry).toLowerCase() === '.ini');
      const nonIgnorableEntries = entries.filter(
        (entry) => !isIgnorable(entry),
      );

      if (nonIgnorableEntries.length > 0) {
        return;
      }

      entries.filter(isIgnorable).forEach((entry) => {
        const entryPath = path.join(resolvedCurrentDirectory, entry);

        try {
          fs.unlinkSync(entryPath);
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } catch (error: any) {
          if (error?.code !== 'ENOENT') {
            throw error;
          }
        }
      });

      fs.rmdirSync(resolvedCurrentDirectory);
      currentDirectory = parentDirectory;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } catch (error: any) {
      if (
        error?.code === 'ENOENT' ||
        error?.code === 'ENOTEMPTY' ||
        error?.code === 'EEXIST'
      ) {
        return;
      }

      throw error;
    }
  }
};

export const createDirectoryIfNotExists = (directoryPath: string): boolean => {
  const resolvedDirectoryPath = path.resolve(resolveUserPath(directoryPath));
  const parentDirectory = path.dirname(resolvedDirectoryPath);

  try {
    const directoryStat = fs.statSync(resolvedDirectoryPath);
    return directoryStat.isDirectory();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      return false;
    }
  }

  try {
    const parentStat = fs.statSync(parentDirectory);

    if (!parentStat.isDirectory()) {
      return false;
    }
  } catch {
    return false;
  }

  try {
    fs.mkdirSync(resolvedDirectoryPath);
    return true;
  } catch {
    return false;
  }
};

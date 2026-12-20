import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildPathMapperContext,
  canonicalizeUri,
  discoverGitRemotes,
  fileUriToPosixPath,
  materializeUri,
  posixPathToFileUri,
} from '../shared/path-mapper.mjs';

test('fileUriToPosixPath and posixPathToFileUri handle macOS, Linux, and Windows URIs', () => {
  assert.equal(fileUriToPosixPath('file:///Users/alice/Desktop/My%20Proj'), '/Users/alice/Desktop/My Proj');
  assert.equal(fileUriToPosixPath('file:///C:/Users/alice/Code'), 'C:/Users/alice/Code');
  assert.equal(fileUriToPosixPath('file:///c%3A/Users/alice/Code'), 'C:/Users/alice/Code');

  assert.equal(posixPathToFileUri('C:/Users/alice/Code'), 'file:///C:/Users/alice/Code');
  assert.equal(posixPathToFileUri('/Users/alice/Desktop/My Proj'), 'file:///Users/alice/Desktop/My%20Proj');
  assert.equal(posixPathToFileUri('/home/alice/proj'), 'file:///home/alice/proj');
});

test('Clean/Smudge round-trips across macOS <-> Windows <-> Linux via pathMap, Git remote, and $HOME', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-pm-'));
  try {
    const macRepo = path.join(tmp, 'mac-code', 'demo-app');
    const winRepo = path.join(tmp, 'win-dev', 'demo-app');
    fs.mkdirSync(path.join(macRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(macRepo, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:org/demo-app.git\n');
    fs.mkdirSync(path.join(winRepo, '.git'), { recursive: true });
    fs.writeFileSync(path.join(winRepo, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/org/demo-app.git\n');

    const macCtx = buildPathMapperContext({
      homeDir: '/Users/alice',
      pathMap: { work: '/Users/alice/Desktop/work' },
      gitIndex: discoverGitRemotes([path.join(tmp, 'mac-code')]),
      fallbackWorkspace: '/Users/alice/Fallback',
    });

    const winCtx = buildPathMapperContext({
      homeDir: 'C:/Users/Alice',
      pathMap: { work: 'D:/Projects/work' },
      gitIndex: discoverGitRemotes([path.join(tmp, 'win-dev')]),
      fallbackWorkspace: 'D:/Fallback',
    });

    // 1. Explicit pathMap
    const canonMap = canonicalizeUri('file:///Users/alice/Desktop/work/sub', macCtx);
    assert.equal(canonMap, 'map:work/sub');
    assert.equal(materializeUri(canonMap, winCtx), 'file:///D:/Projects/work/sub');

    // 2. Git remote auto-matching (SSH on Mac, HTTPS on Windows)
    const macRepoUri = posixPathToFileUri(`${macRepo}/src`);
    const canonGit = canonicalizeUri(macRepoUri, macCtx);
    assert.equal(canonGit, 'git:github.com/org/demo-app#src');
    assert.equal(materializeUri(canonGit, winCtx), posixPathToFileUri(`${winRepo}/src`));

    // 3. Relative $HOME
    const canonHome = canonicalizeUri('file:///Users/alice/Desktop/notes', macCtx);
    assert.equal(canonHome, 'home:Desktop/notes');
    assert.equal(materializeUri(canonHome, winCtx), 'file:///C:/Users/Alice/Desktop/notes');

    // 4. Canonical form computed on Windows matches Mac identically
    assert.equal(canonicalizeUri('file:///c%3A/Users/Alice/Desktop/notes', winCtx), canonHome);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

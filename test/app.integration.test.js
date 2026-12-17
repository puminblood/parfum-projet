import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';

const password = 'Parfum-Local-Test-2026!';
const shutdownToken = 'test-only-shutdown-token';

async function unusedPort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => listener.listen(0, '127.0.0.1', error => error ? reject(error) : resolve()));
  const { port } = listener.address();
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer(baseUrl, child, output) {
  let lastResponse = 'aucune réponse HTTP';
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null) throw new Error(`Le serveur s’est arrêté au démarrage : ${output()}`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return;
      lastResponse = `HTTP ${response.status}: ${await response.text()}`;
    } catch (error) { lastResponse = `${error.message}${error.cause?.code ? ` (${error.cause.code})` : ''}`; }
    await delay(50);
  }
  throw new Error(`Le serveur n’a pas démarré à temps (${lastResponse}) : ${output()}`);
}

test('l’application chiffre la base, exige le mot de passe et protège les routes de données', async () => {
  const dataDirectory = await mkdtemp(path.join(os.tmpdir(), 'parfum-integration-'));
  const port = await unusedPort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['server/index.js'], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      PORT: String(port),
      PARFUM_DATA_DIR: dataDirectory,
      PARFUM_OPEN_BROWSER: '0',
      PARFUM_SHUTDOWN_TOKEN: shutdownToken
    },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  let secondChild;
  let secondOutput = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk; });

  try {
    await waitForServer(baseUrl, child, () => output);

    const lockedResponse = await fetch(`${baseUrl}/api/projects`);
    assert.equal(lockedResponse.status, 401, 'les données doivent rester inaccessibles sans déverrouillage');
    assert.deepEqual(await (await fetch(`${baseUrl}/api/auth-state`)).json(), { configured: false, authenticated: false });

    const unlockResponse = await fetch(`${baseUrl}/api/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    assert.equal(unlockResponse.status, 200);
    const setCookie = unlockResponse.headers.get('set-cookie') || '';
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /SameSite=Strict/i);
    assert.match(setCookie, /Max-Age=43200/i, 'la session doit expirer après douze heures');
    const sessionCookie = setCookie.split(';', 1)[0];
    assert.ok(sessionCookie.startsWith('parfum_session='));
    assert.deepEqual(await (await fetch(`${baseUrl}/api/auth-state`, { headers: { Cookie: sessionCookie } })).json(), { configured: true, authenticated: true });

    const forbiddenWithoutCookie = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Ne doit pas être créé' })
    });
    assert.equal(forbiddenWithoutCookie.status, 401);

    const forbiddenOrigin = await fetch(`${baseUrl}/api/projects`, {
      headers: { Cookie: sessionCookie, Origin: 'https://site-externe.invalid' }
    });
    assert.equal(forbiddenOrigin.status, 403, 'une origine externe ne doit pas pouvoir lire les projets');

    const title = 'Essai parfum secret - lavande';
    const createResponse = await fetch(`${baseUrl}/api/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        title,
        client: 'Client confidentiel',
        brief: 'Boisé, musqué, avec une note de lavande',
        stage: 'selection',
        deadline: '2027-01-15',
        participants: [{ name: 'Évaluatrice locale', role: 'parfumeur' }],
        references: ['Référence confidentielle']
      })
    });
    const createBody = await createResponse.text();
    assert.equal(createResponse.status, 201, `${createBody}\n${output}`);
    const project = JSON.parse(createBody);
    assert.equal(project.title, title);
    assert.equal(project.participants[0].name, 'Évaluatrice locale');
    assert.equal(project.references[0].label, 'Référence confidentielle');

    const noteResponse = await fetch(`${baseUrl}/api/projects/${project.id}/notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ body: 'Observation privée', show_on_dashboard: true })
    });
    assert.equal(noteResponse.status, 201, `${await noteResponse.text()}\n${output}`);

    const projectList = await fetch(`${baseUrl}/api/projects`, { headers: { Cookie: sessionCookie } });
    assert.equal(projectList.status, 200);
    const projects = await projectList.json();
    assert.equal(projects.length, 1);
    assert.equal(projects[0].dashboard_note.body, 'Observation privée');
    assert.equal(projects[0].note_count, 1);

    const eventResponse = await fetch(`${baseUrl}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({
        title: 'Rendez-vous de test',
        date: '2027-01-20',
        start_time: '09:00',
        end_time: '10:00',
        all_day: false
      })
    });
    const eventBody = await eventResponse.text();
    assert.equal(eventResponse.status, 201, `${eventBody}\n${output}`);
    assert.equal(JSON.parse(eventBody).title, 'Rendez-vous de test');

    const perfumeResponse = await fetch(`${baseUrl}/api/perfumes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: sessionCookie },
      body: JSON.stringify({ name: 'Parfum de test', top_notes: ['bergamote'] })
    });
    assert.equal(perfumeResponse.status, 201, `${await perfumeResponse.text()}\n${output}`);
    const perfumeSearchResponse = await fetch(`${baseUrl}/api/perfumes?q=bergamote`, {
      headers: { Cookie: sessionCookie }
    });
    assert.equal(perfumeSearchResponse.status, 200);
    const perfumeResults = await perfumeSearchResponse.json();
    assert.equal(perfumeResults.length, 1, 'la recherche par note doit réutiliser le même paramètre SQL');
    assert.equal(perfumeResults[0].name, 'Parfum de test');

    const wrongPassword = await fetch(`${baseUrl}/api/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: 'Mauvais-mot-de-passe' })
    });
    assert.equal(wrongPassword.status, 401, 'un mot de passe incorrect ne doit pas ouvrir une session');

    const shutdownResponse = await fetch(`${baseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'X-Parfum-Shutdown': shutdownToken }
    });
    assert.equal(shutdownResponse.status, 202);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Le serveur ne s’est pas arrêté à temps.')), 5000);
      child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Code de sortie ${code}: ${output}`)); });
    });

    const encryptedFile = await readFile(path.join(dataDirectory, 'parfum.sqlite'));
    for (const secret of [title, 'Client confidentiel', 'Observation privée', 'Référence confidentielle']) {
      assert.equal(encryptedFile.includes(Buffer.from(secret)), false, `la base ne doit pas contenir le texte clair « ${secret} »`);
    }

    const secondPort = await unusedPort();
    const secondBaseUrl = `http://127.0.0.1:${secondPort}`;
    secondChild = spawn(process.execPath, ['server/index.js'], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        PORT: String(secondPort),
        PARFUM_DATA_DIR: dataDirectory,
        PARFUM_OPEN_BROWSER: '0',
        PARFUM_SHUTDOWN_TOKEN: shutdownToken
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    secondChild.stdout.setEncoding('utf8').on('data', chunk => { secondOutput += chunk; });
    secondChild.stderr.setEncoding('utf8').on('data', chunk => { secondOutput += chunk; });
    await waitForServer(secondBaseUrl, secondChild, () => secondOutput);
    assert.deepEqual(await (await fetch(`${secondBaseUrl}/api/auth-state`)).json(), { configured: true, authenticated: false });
    assert.equal((await fetch(`${secondBaseUrl}/api/projects`)).status, 401);

    const secondUnlock = await fetch(`${secondBaseUrl}/api/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password })
    });
    assert.equal(secondUnlock.status, 200, secondOutput);
    const secondCookie = (secondUnlock.headers.get('set-cookie') || '').split(';', 1)[0];
    assert.deepEqual(await (await fetch(`${secondBaseUrl}/api/auth-state`, { headers: { Cookie: secondCookie } })).json(), { configured: true, authenticated: true });
    const persistedProjectsResponse = await fetch(`${secondBaseUrl}/api/projects`, { headers: { Cookie: secondCookie } });
    assert.equal(persistedProjectsResponse.status, 200);
    const persistedProjects = await persistedProjectsResponse.json();
    assert.equal(persistedProjects[0].title, title, 'les données doivent rester lisibles après redémarrage avec le bon mot de passe');

    const secondShutdown = await fetch(`${secondBaseUrl}/api/shutdown`, {
      method: 'POST',
      headers: { 'X-Parfum-Shutdown': shutdownToken }
    });
    assert.equal(secondShutdown.status, 202);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Le second serveur ne s’est pas arrêté à temps.')), 5000);
      secondChild.once('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`Code de sortie ${code}: ${secondOutput}`)); });
    });
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await new Promise(resolve => child.once('exit', resolve));
    }
    if (secondChild?.exitCode === null) {
      secondChild.kill();
      await new Promise(resolve => secondChild.once('exit', resolve));
    }
    await rm(dataDirectory, { recursive: true, force: true });
  }
});

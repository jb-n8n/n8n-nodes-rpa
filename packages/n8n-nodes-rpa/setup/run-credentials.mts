// The setup run's credentials of the form: the secrets made here (registered at once), the form's Basic Auth login
// (--form-login basic), RPA Step Signing, RPA Step Verification, and a signing key replaced in place (replace-key.mts).
import { randomBytes } from 'node:crypto';
import { redactor, say, Stop } from './io.mjs';
import { clean } from './n8n-api.mjs';
import { type KeyPair, keyIdFor, newKeyPair, privateKeyParts, signingData, verifyData } from './keypair.mjs';
import { FORM, SIGNING, VERIFY } from './options.mjs';
import { credential, ownerProject, type Ref, replaceData } from './ownership.mjs';
import { holdersNow, keyNotReplaced, moveHolders, stillHolding } from './replace-key.mjs';
import type { Decided } from './run-form.mjs';
import type { Finds } from './run-found.mjs';
import type { RunContext } from './run-project.mjs';
import { nameAndId } from './run-shared.mjs';
import { NODE } from './template.mjs';

const newPassword = () => randomBytes(24).toString('base64url'); // 32 characters

/** The form's login, the signing key and the verification credential: made, kept, or (a signing key) replaced. */
export async function makeCredentials(ctx: RunContext, finds: Finds, decided: Decided) {
  const { client, options, basic, siteForm, list, projectId, createIn, home } = ctx;
  const { SITE, found, verifyNotPicked } = finds;
  const { replacePlan, legacyKey } = decided;
  // The secrets made here are registered at once: from now on no output can print them by mistake.
  let formPassword: string | undefined = basic ? newPassword() : undefined;
  // A key pair: its private key goes into RPA Step Signing only, never into output (each part is registered).
  let madeKey: KeyPair | undefined = newKeyPair(keyIdFor(new Date()));
  redactor.add(formPassword);
  for (const part of privateKeyParts(madeKey.privateKey)) redactor.add(part);
  const of = (spec: { name: string }) => found.get(spec.name) ?? { others: [] };
  if (siteForm) {
    // A second form signs with the key the first one uses: this run never makes another key beside one the project has.
    const keyThere = list.items.find((c) => c?.type === SIGNING.type && (!home || ownerProject(c, 'credential') === home));
    if (!of(SIGNING).mine && keyThere) {
      throw new Stop(`A form for a Site Login signs with the RPA Step Signing key your other forms use, and this run does not use that credential (id ${clean(keyThere.id)}). In a shared project, answer y when asked, or add --reuse-project-credentials. No key or form was made.`);
    }
    if (SITE && !of(SITE).mine && !options.sampleSite) throw new Stop(`A form for the Site Login "${clean(SITE.name)}" needs that credential, and this run does not use what it found in the shared project. Answer y when asked, or add --reuse-project-credentials. Nothing was made.`);
  }

  // The form's login: only with --form-login basic. With n8n's sign-in there is nothing to make.
  let formRef: Ref | undefined;
  if (basic) {
    // A login this command did not make: n8n never shows its user name, so a new password cannot be set here.
    const login = of(FORM).mine;
    if (options.newFormPassword && login && login.name !== FORM.name) throw new Stop(`--new-form-password sets a new password only on the form login this command made, "${FORM.name}". The form uses ${nameAndId(login)}: change its password in n8n. Nothing was changed.`, 2);
    const form = await credential(client, of(FORM), projectId, FORM, () => ({ user: FORM.user, password: formPassword }),
      options.newFormPassword ? 'a new password is set below' : 'its password was made earlier and stays as it is');
    formRef = form.ref;
    if (!form.created) {
      if (options.newFormPassword) await replaceData(client, form.ref, FORM.type, { user: FORM.user, password: formPassword });
      else formPassword = undefined;
    }
  }

  const replaceKey = options.replaceSigningKey;
  const pair = madeKey;
  const signing = await credential(client, of(SIGNING), projectId, SIGNING, () => signingData(pair),
    replaceKey ? 'a new key pair is set below' : 'its key stays as it is');
  if (!signing.created && !replaceKey) madeKey = undefined;
  // RPA Step Verification: the project's own is used and never changed (n8n gives no credential's data back, so its
  // public keys cannot be added to); one is made only beside a key pair made now, holding its public key, and the 0.2
  // key given after REPLACE as its Legacy HMAC Key.
  let verifyRef: Ref | undefined;
  let verifyMade = false;
  let addPublicKey = false;
  if (verifyNotPicked) {
    say(`not picked: your project has several RPA Step Verification credentials, ${verifyNotPicked}, and without a terminal this run picks none. Pick one on "${NODE.importSteps}" in n8n.`);
  } else if (of(VERIFY).mine || madeKey) {
    const verify = await credential(client, of(VERIFY), createIn(VERIFY), VERIFY, () => ({ ...verifyData(pair), ...(legacyKey ? { legacySecretKey: legacyKey } : {}) }), 'its public keys stay as they are');
    verifyRef = verify.ref;
    verifyMade = verify.created;
    addPublicKey = madeKey !== undefined && !verify.created;
  }
  // A key replaced in place: first the Run Steps nodes that hold it get RPA Step Verification; then, from the workflows
  // listed again, no Run Steps node may hold it any more, or the run stops with the key unchanged (no workflow that runs
  // bots ever holds the new private key). Without an RPA Step Verification nothing is moved and the key stays.
  if (!signing.created && replaceKey) {
    const holding = { id: signing.ref.id, name: signing.ref.name };
    if (replacePlan?.holders.length && !verifyRef) throw new Stop(`This run has no RPA Step Verification to put on the Run Steps nodes that hold ${nameAndId(signing.ref)}: pick one at a terminal, or make one, then run this again. Nothing was moved and the key was not replaced.`);
    const moves = replacePlan?.holders.length ? await moveHolders(client, replacePlan) : undefined;
    const unwind = { signing: holding, plan: replacePlan, moves, verify: verifyRef ? { ref: verifyRef, created: verifyMade, type: VERIFY.type } : undefined, legacyKey, pairKeyId: pair.keyId };
    const now = await holdersNow(client, holding);
    if ('unread' in now || now.still.length || moves?.notMoved.size) {
      throw new Stop(await keyNotReplaced(client, unwind, 'unread' in now ? now : { still: stillHolding(now.still, replacePlan, moves) }));
    }
    try {
      await replaceData(client, signing.ref, SIGNING.type, signingData(pair));
    } catch (err) {
      if (!(err instanceof Stop) || (!verifyMade && !moves?.moved.length)) throw err;
      throw new Stop(await keyNotReplaced(client, unwind, { refused: `${err.message.replace(/ Nothing else was changed\.$/, '')}` }));
    }
  }
  return { formPassword, madeKey, of, formRef, pair, signing, verifyRef, addPublicKey };
}

export type Creds = Awaited<ReturnType<typeof makeCredentials>>;

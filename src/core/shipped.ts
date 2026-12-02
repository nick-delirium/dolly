/**
 * Fingerprints of what dolly wrote into install paths before installs were
 * recorded (dolly 1.0.0 and every commit before it).
 *
 * From 1.1 on, the install manifest (core/manifest.ts) says which bytes dolly
 * wrote where. An install made by 1.0 left no record, so its files are
 * recognised by content: the first 24 hex digits of the sha-256 of every
 * skill, command (as copied, and as converted for pi and zcode), opencode
 * plugin, pi extension and Cursor/Windsurf rule file any of those versions
 * shipped. A file whose bytes are on this list is dolly's own — an identical
 * copy is in dolly's history — so it may be replaced or removed without
 * losing anything; any other file at a dolly path is left alone and reported.
 *
 * Frozen: generated once from git history up to v1.0.0. Never add to it —
 * later releases are covered by the manifest.
 */
import { hashText } from './fsx.js';

const FILES = new Set([
  '06b18a2d35dfe8be466add44',
  '07b9f4d4d4d42afef817264c',
  '109c6fbda56e12a241317715',
  '1b79d3328eaacabda48c5358',
  '1d4d4e5a5df0e7e6c31db62f',
  '1f873e6d621fc72262b06ddb',
  '2103406acce68c2429906463',
  '2131dc0b2f0d872aa6df90cc',
  '263c5532d795c085d168e491',
  '26b2fde2e24993bc65f45263',
  '271d129ce8d66bc49671889d',
  '30bbaee9ed2f9ffc235c868a',
  '36cbe332a0d3b4cced6e3c7b',
  '375b04a2bee222e70c4b5c21',
  '39776fbae7dbc15536c23cb9',
  '39b0d8885825c936cfce10fa',
  '39b8466d6a17a600cf54aec0',
  '3a448534bb4553375ca341d0',
  '3ab06c0fb62433409dc64432',
  '4110e218a39585e866bcc563',
  '415a30b8701cb2c7688d2204',
  '4485d6b5dc202ee712217b4d',
  '48e3c2249eca3b19e10725e4',
  '4aa4c0b4e5f4b9a12eec4eec',
  '5040e5ec929047d482015543',
  '5198d249e026a5e74c99bb15',
  '52471fe848ad370dba9309ce',
  '52d7ea2a176076baa3def3f0',
  '531ca53cece5e8fc754bf1ec',
  '53d61ea741be7c71031ac1ef',
  '5dbc520094a34ba87559c24d',
  '600cb1be2fbffd7a479e0235',
  '60a8cd1ceec8c1e18bff8c8c',
  '640457ec5d459da41d05bfe6',
  '653ff94ea23442eaf181ef73',
  '67361a5f5e137cbf1d9f23b2',
  '6792907f48e60ee1fe2f807d',
  '6a7b813b774b164b392615d0',
  '6d321af3235cd2112c6040ff',
  '6ec4f85a9260d3504422ed03',
  '7074c0b0b16b0ff2ccfa8069',
  '76a6635671690e17e3727b06',
  '7df5ccecd228861886fa8ec5',
  '80e4bf8357aca41c02313160',
  '825237216b65e81f20a083dd',
  '83205ccd26708f21dde42eee',
  '873b2ccc9fbad64f12c7bbcb',
  '8a81d46c9912e793d45e1f5f',
  '8dc35575841ecfa0ddb2e395',
  '8e6c4552e6d19a896e016360',
  '91328127f79068998929e268',
  '98ce6b387cea140ef966f81f',
  '9b64e98ce32ba9bc82b0a315',
  '9f73469a1d324bddf9d9eb17',
  'a6a358364497d9272efa8c8b',
  'a95762a084a62ef1f996903d',
  'aa688af33b248673eb410e98',
  'abb837c524488f299c9b5674',
  'ac40a0fb98473d971b4d67dc',
  'ac716142751c90ee082e9619',
  'acd8d9d254d7ce9d16b8f734',
  'b01f34e29ae94cb2975c41ce',
  'b0bdd9f516cec792249fdd0f',
  'b23a4ddecc1f4c7840101242',
  'b2a4a1269b526db8e5b560b7',
  'b6fae995afe8158b45f0d80a',
  'b758919f314a1cb77f2ea39c',
  'b95719a5695027af894aef8e',
  'bc4a288ca3ab1a25998eed95',
  'bcb00cfdfbad4b98531b84f2',
  'beadd3dd71e4313ed06b91dc',
  'c088f2d489b34b7660edbd14',
  'c3bd110d79a49a8530b22215',
  'c5995b8c114f59c0b83e87c3',
  'c6f986b6f97ad281178f3675',
  'ca43db843fbae9a34e44d8c7',
  'd1606be34ecdba912148192b',
  'd1f2d52ae6f86f6b2be4efcc',
  'df2795eb281a52554d61ab60',
  'e314394c520408bedd965ccc',
  'e3860566be3e727e113a331a',
  'e5b50398e999951f217be5eb',
  'e644b7f80e18e3a7b5847c65',
  'e7693d7e3c2e4309acf446f6',
  'eabd062f64a251e2b551b02f',
  'eb156bcf759c2e5c9c72114a',
  'ecc72203cbe107b71ba784a6',
  'ef9e1273ef671280b971e4dc',
  'efd147156927718a27635416',
  'f04cc23735195f6f1ac8a8ed',
  'f05789a99203c0ef7fa9e0b1',
  'f52b1308203d3bd0edc1bdba',
  'fa6bc1bfba0ba89fb6c693c3',
  'fbf14f937d60c076b92937e8',
  'fca637ba8c033f27adcb13d1',
]);

/** instruction-block bodies (between the markers, trimmed) dolly ≤1.0 wrote */
const BLOCKS = new Set([
  '19564c569743ae3616206f08',
  '2e27f1f77344d2a6516a19d4',
  '5ae8c32a63d940472d050383',
  '89ca7575ab7da246c9b33fb7',
  'a4f48dae9babf97405efbf2e',
  'ab3e5f87ad32f7857671f623',
  'dd05fa78b012b2f1e30a6f87',
  'ef90b994541bb52590e2b5cb',
]);

const short = (text: string) => hashText(text).slice(0, 24);

/** these exact bytes were shipped by dolly 1.0 or earlier */
export function shippedBefore(text: string): boolean {
  return FILES.has(short(text));
}

/** an instruction block body (trimmed, no version stamp) a dolly ≤1.0 wrote */
export function knownOldBlock(body: string): boolean {
  return BLOCKS.has(short(body.trim()));
}

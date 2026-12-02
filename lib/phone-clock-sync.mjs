import {rigError} from './camerascope-protocol.mjs';

const adbHelp = 'Connect the phone with USB or paired wireless debugging and authorize this computer.';
const clockHelp = 'Check that Android permits setting the time and that automatic date and time will not override it.';
const toleranceMs = 1000;

export async function syncPhoneClocks(phones, config, run, now) {
  const adb = args => run(config.adbExecutable || 'adb', args, {timeout:10000, windowsHide:true, maxBuffer:64*1024});
  const devices = new Map();
  if (phones.some(phone => phone.responding)) {
    try {
      const {stdout} = await adb(['devices']);
      for (const line of stdout.split(/\r?\n/)) {
        const [serial, state] = line.split('\t');
        if (serial && state) devices.set(serial, state.trim());
      }
    } catch (error) {
      throw rigError('ADB_UNAVAILABLE', 'Could not list Android devices on the lab computer.',
        error.code === 'ENOENT' ? 'Install Android Platform Tools or set adbExecutable in the local rig configuration.' : 'Check that ADB is running on the lab computer and retry.');
    }
  }

  const targets = phones.map(phone => {
    const configured = config.phones.find(entry => entry.id === phone.id)?.serial;
    const serial = typeof configured === 'string' && configured.trim();
    if (serial) return [serial];
    const matches = [...devices.keys()].filter(device => device.startsWith(`${phone.ip}:`) && /^\d+$/.test(device.slice(phone.ip.length + 1)));
    const connected = matches.filter(device => devices.get(device) === 'device');
    return connected.length ? connected : matches;
  });

  return Promise.all(phones.map(async (phone, index) => {
    const result = {id:phone.id, name:phone.name, ip:phone.ip};
    const skip = message => ({...result, ok:false, skipped:true, message});
    const fail = (code, message, next) => ({...result, ok:false, error:{code, message, next}});
    if (!phone.responding) return skip('Offline in CameraScope.');

    const matches = targets[index];
    const [serial] = matches;
    if (matches.length > 1 || (serial && targets.some((other, i) => i !== index && other.includes(serial)))) {
      return fail('ADB_TARGET_AMBIGUOUS', 'The ADB device could not be matched to one phone.', 'Set a unique ADB serial for this phone in the local rig configuration.');
    }
    if (!serial) return fail('ADB_SERIAL_MISSING', 'No ADB device matches this phone’s IP address.', `${adbHelp} Set its serial in the local rig configuration for USB or named wireless devices.`);
    const state = devices.get(serial);
    if (!state || state === 'offline') return skip('Disconnected or offline in ADB.');
    if (state !== 'device') return fail('ADB_NOT_READY', `ADB reports ${state}.`, adbHelp);

    const shell = (...args) => adb(['-s', serial, 'shell', ...args]);
    try {
      await shell('cmd', 'alarm', 'set-time', String(now()));
    } catch (error) {
      const detail = String(error.stderr || error.stdout || '').trim();
      if (/^adb(?:\.exe)?: (?:error: )?device(?: '[^']+')? (?:offline|not found)\b/i.test(detail)) return skip('Disconnected or offline in ADB.');
      return fail('CLOCK_SET_FAILED', detail.slice(0, 240) || 'ADB could not set the phone clock.', clockHelp);
    }
    try {
      const before = now();
      const {stdout} = await shell('date', '+%s%N');
      const after = now();
      const reading = stdout.trim();
      const phoneMs = /^\d{10,}$/.test(reading) ? Number(reading.slice(0, -6)) : NaN;
      // The phone sampled its clock sometime during this readback request.
      if (Number.isSafeInteger(phoneMs) && phoneMs >= after - toleranceMs && phoneMs <= before + toleranceMs) {
        return {...result, ok:true, checkedAt:after};
      }
    } catch {
      // A successful clock write still needs a separate readback.
    }
    return fail('CLOCK_UNVERIFIED', 'The phone clock could not be verified within one second of the lab computer.', clockHelp);
  }));
}

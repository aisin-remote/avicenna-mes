import { describe, expect, it } from 'vitest';
import { istirahatNyata, menitBersih, type Jendela } from './efisiensi-produksi';
import {
  bulatkanMenit,
  diamTanpaCatatan,
  jendelaKirimPada,
  shiftProduktifPada,
  jendelaKirim,
  jendelaProduktif,
  menitPerPart,
  menitWajarBox,
  susunDokumenWaktu,
  type KeadaanLine,
} from './waktu-produksi';

// Jam kerja PKB AIIA Pasal 22 (sama untuk UNIT, BODY, ELEC).
const S1 = { startTime: '06:00', endTime: '14:15' };
const S2 = { startTime: '14:10', endTime: '22:15' };
const S3 = { startTime: '22:10', endTime: '06:05' };
const IST1 = [
  { startTime: '09:20', endTime: '09:30' },
  { startTime: '12:00', endTime: '12:40' },
];
const IST2 = [
  { startTime: '15:30', endTime: '15:45' },
  { startTime: '18:00', endTime: '18:30' },
  { startTime: '21:00', endTime: '21:10' },
];
const IST3 = [
  { startTime: '00:30', endTime: '00:55' },
  { startTime: '04:45', endTime: '05:00' },
];
const HARI = '2026-12-15';

const jam = (h: number, m: number, hari = 15) => new Date(2026, 11, hari, h, m);
const rentang = (h1: number, m1: number, h2: number, m2: number): Jendela => ({
  dari: jam(h1, m1),
  sampai: jam(h2, m2),
});

function line1(extra: Partial<KeadaanLine<string>> = {}): KeadaanLine<string> {
  return {
    produktif: jendelaProduktif(HARI, S1),
    istirahat: istirahatNyata(HARI, S1, IST1),
    berhenti: [],
    jalan: [{ partId: 'A', dari: jam(6, 0), sampai: null }],
    ...extra,
  };
}

describe('jam produktif dan briefing', () => {
  it('5 menit pertama tiap shift = briefing', () => {
    expect(jendelaProduktif(HARI, S1).dari).toEqual(jam(6, 5));
    expect(jendelaProduktif(HARI, S2).dari).toEqual(jam(14, 15));
    expect(jendelaProduktif(HARI, S3).dari).toEqual(jam(22, 15));
  });

  it('tumpang 5 menit antar shift tidak terhitung dua kali', () => {
    // Shift I produktif s.d. 14:15, Shift II mulai produktif 14:15.
    expect(jendelaProduktif(HARI, S1).sampai).toEqual(jendelaProduktif(HARI, S2).dari);
    expect(jendelaProduktif(HARI, S2).sampai).toEqual(jendelaProduktif(HARI, S3).dari);
    // Shift III produktif s.d. 06:05 esok, Shift I esok mulai produktif 06:05.
    expect(jendelaProduktif(HARI, S3).sampai).toEqual(jendelaProduktif('2026-12-16', S1).dari);
  });

  it('tiga shift produktif = 24 jam penuh dikurangi istirahat', () => {
    const total =
      menitBersih(jendelaProduktif(HARI, S1), istirahatNyata(HARI, S1, IST1)) +
      menitBersih(jendelaProduktif(HARI, S2), istirahatNyata(HARI, S2, IST2)) +
      menitBersih(jendelaProduktif(HARI, S3), istirahatNyata(HARI, S3, IST3));
    expect(total).toBe(24 * 60 - (50 + 55 + 40));
  });
});

describe('jendelaKirim', () => {
  it('Shift I: sejajar jam dinding, terpotong di 06:05 dan 14:15', () => {
    const j = jendelaKirim(jendelaProduktif(HARI, S1));
    expect(j[0]).toEqual(rentang(6, 5, 6, 10));
    expect(j[1]).toEqual(rentang(6, 10, 6, 20));
    expect(j.at(-1)).toEqual(rentang(14, 10, 14, 15));
    expect(j).toHaveLength(50);
  });

  it('Shift III menyeberang tengah malam tanpa celah', () => {
    const j = jendelaKirim(jendelaProduktif(HARI, S3));
    expect(j[0]).toEqual(rentang(22, 15, 22, 20));
    expect(j.at(-1)).toEqual({ dari: jam(6, 0, 16), sampai: jam(6, 5, 16) });
    for (let i = 1; i < j.length; i++) expect(j[i]!.dari).toEqual(j[i - 1]!.sampai);
  });
});

describe('shiftProduktifPada dan jendelaKirimPada', () => {
  const SHIFTS = [
    { code: '1', ...S1 },
    { code: '2', ...S2 },
    { code: '3', ...S3 },
  ];

  it('14:12 milik Shift I, bukan Shift II yang sedang briefing', () => {
    const s = shiftProduktifPada(jam(14, 12), SHIFTS)!;
    expect(s.shift.code).toBe('1');
    expect(jendelaKirimPada(jam(14, 12), s.produktif)).toEqual(rentang(14, 10, 14, 15));
  });

  it('14:17 milik Shift II, jendelanya mulai 14:15', () => {
    const s = shiftProduktifPada(jam(14, 17), SHIFTS)!;
    expect(s.shift.code).toBe('2');
    expect(jendelaKirimPada(jam(14, 17), s.produktif)).toEqual(rentang(14, 15, 14, 20));
  });

  it('02:00 milik Shift III yang mulai kemarin', () => {
    const s = shiftProduktifPada(jam(2, 0), SHIFTS)!;
    expect(s.shift.code).toBe('3');
    expect(s.tanggal).toBe('2026-12-14');
  });

  it('06:03 masih Shift III kemarin; Shift I baru produktif 06:05', () => {
    const s = shiftProduktifPada(jam(6, 3), SHIFTS)!;
    expect(s.shift.code).toBe('3');
    expect(jendelaKirimPada(jam(6, 3), s.produktif)).toEqual(rentang(6, 0, 6, 5));
  });

  it('tanpa master jam kerja: jendela polos', () => {
    expect(shiftProduktifPada(jam(10, 3), [])).toBeNull();
    expect(jendelaKirimPada(jam(10, 3, 15), null)).toEqual(rentang(10, 0, 10, 10));
  });
});

describe('menitPerPart: istirahat di tengah jendela', () => {
  it('jendela yang seluruhnya istirahat = 0 menit', () => {
    expect(menitPerPart(rentang(12, 0, 12, 10), line1()).size).toBe(0);
    expect(menitPerPart(rentang(9, 20, 9, 30), line1()).size).toBe(0);
  });

  it('istirahat mulai di tengah jendela', () => {
    expect(menitPerPart(rentang(9, 10, 9, 20), line1()).get('A')).toBe(10);
    expect(menitPerPart(rentang(9, 15, 9, 25), line1()).get('A')).toBe(5);
  });

  it('istirahat selesai di tengah jendela (Shift II 15:30–15:45)', () => {
    const l: KeadaanLine<string> = {
      produktif: jendelaProduktif(HARI, S2),
      istirahat: istirahatNyata(HARI, S2, IST2),
      berhenti: [],
      jalan: [{ partId: 'A', dari: jam(14, 15), sampai: null }],
    };
    expect(menitPerPart(rentang(15, 30, 15, 40), l).size).toBe(0);
    expect(menitPerPart(rentang(15, 40, 15, 50), l).get('A')).toBe(5);
  });

  it('briefing memotong jendela pertama shift', () => {
    expect(menitPerPart(rentang(6, 0, 6, 10), line1()).get('A')).toBe(5);
  });

  it('Shift III: istirahat 04:45 esok hari', () => {
    const l: KeadaanLine<string> = {
      produktif: jendelaProduktif(HARI, S3),
      istirahat: istirahatNyata(HARI, S3, IST3),
      berhenti: [],
      jalan: [{ partId: 'A', dari: jam(22, 15), sampai: null }],
    };
    const r = { dari: jam(4, 40, 16), sampai: jam(4, 50, 16) };
    expect(menitPerPart(r, l).get('A')).toBe(5);
  });
});

describe('menitPerPart: line stop dan dandori', () => {
  it('line stop dipotong', () => {
    const l = line1({ berhenti: [{ dari: jam(10, 2), sampai: jam(10, 6) }] });
    expect(menitPerPart(rentang(10, 0, 10, 10), l).get('A')).toBe(6);
  });

  it('stop yang masih terbuka dipotong sampai batas', () => {
    const l = line1({ berhenti: [{ dari: jam(10, 4), sampai: null }] });
    expect(menitPerPart(rentang(10, 0, 10, 10), l, jam(10, 8)).get('A')).toBe(4);
  });

  it('stop yang tumpang dengan istirahat tidak dipotong dua kali', () => {
    const l = line1({ berhenti: [{ dari: jam(11, 55), sampai: jam(12, 5) }] });
    expect(menitPerPart(rentang(11, 50, 12, 0), l).get('A')).toBe(5);
  });

  it('ganti part di tengah jendela: dandori (line stop) tidak masuk ke part mana pun', () => {
    const l = line1({
      jalan: [
        { partId: 'A', dari: jam(6, 0), sampai: jam(10, 4) },
        { partId: 'B', dari: jam(10, 4), sampai: null },
      ],
      berhenti: [{ dari: jam(10, 4), sampai: jam(10, 7) }],
    });
    const m = menitPerPart(rentang(10, 0, 10, 10), l);
    expect(m.get('A')).toBe(4);
    expect(m.get('B')).toBe(3);
  });
});

describe('menitPerPart: beberapa part jalan bersamaan', () => {
  it('dibagi rata', () => {
    const l = line1({
      jalan: [
        { partId: 'KANAN', dari: jam(6, 0), sampai: null },
        { partId: 'KIRI', dari: jam(6, 0), sampai: null },
      ],
    });
    const m = menitPerPart(rentang(10, 0, 10, 10), l);
    expect(m.get('KANAN')).toBe(5);
    expect(m.get('KIRI')).toBe(5);
  });

  it('dibagi rata hanya selama bersamaan', () => {
    const l = line1({
      jalan: [
        { partId: 'A', dari: jam(6, 0), sampai: null },
        { partId: 'B', dari: jam(10, 4), sampai: null },
        { partId: 'C', dari: jam(10, 7), sampai: null },
      ],
    });
    const m = menitPerPart(rentang(10, 0, 10, 10), l);
    // 10:00–10:04 A sendiri, 10:04–10:07 A+B, 10:07–10:10 A+B+C.
    expect(m.get('A')).toBeCloseTo(4 + 1.5 + 1);
    expect(m.get('B')).toBeCloseTo(1.5 + 1);
    expect(m.get('C')).toBeCloseTo(1);
    expect(bulatkanMenit(m.get('C')!)).toBe(1);
  });
});

describe('susunDokumenWaktu', () => {
  it('waktu jendela tanpa scan terbawa ke dokumen berikutnya', () => {
    const d = susunDokumenWaktu([
      { qty: 0, menit: 10 },
      { qty: 0, menit: 10 },
      { qty: 1, menit: 10 },
      { qty: 2, menit: 10 },
    ]);
    expect(d).toEqual([
      { indeks: 2, qty: 1, menit: 30 },
      { indeks: 3, qty: 2, menit: 10 },
    ]);
  });

  it('sisa di akhir shift menjadi baris qty 0', () => {
    const d = susunDokumenWaktu([
      { qty: 1, menit: 10 },
      { qty: 0, menit: 10 },
      { qty: 0, menit: 5 },
    ]);
    expect(d).toEqual([
      { indeks: 0, qty: 1, menit: 10 },
      { indeks: 2, qty: 0, menit: 15 },
    ]);
  });

  it('total menit dokumen = total menit shift', () => {
    const ember = [3, 0, 0, 1, 0, 2, 0].map((qty, i) => ({ qty, menit: i === 4 ? 0 : 10 }));
    const total = susunDokumenWaktu(ember).reduce((n, d) => n + d.menit, 0);
    expect(total).toBe(60);
  });

  it('jendela tanpa scan dan tanpa waktu tidak menghasilkan dokumen', () => {
    expect(susunDokumenWaktu([{ qty: 0, menit: 0 }])).toEqual([]);
  });
});

describe('menitWajarBox: cycle time per pcs, scan per box', () => {
  it('cycle time × qty box yang discan', () => {
    expect(menitWajarBox(30, 50)).toBe(25);
    expect(menitWajarBox(30, 30)).toBe(15); // box tidak penuh
  });

  it('line mold: cycle time per shot dibagi pcs part itu per shot', () => {
    expect(menitWajarBox(60, 50, 1)).toBe(50);
    expect(menitWajarBox(60, 50, 2)).toBe(25);
  });

  it('cycle time kosong atau qty 0 tidak bisa dinilai', () => {
    expect(menitWajarBox(null, 50)).toBeNull();
    expect(menitWajarBox(0, 50)).toBeNull();
    expect(menitWajarBox(30, 0)).toBeNull();
  });
});

describe('diamTanpaCatatan', () => {
  const s = (h: number, m: number, menitWajar: number | null = 25, partId = 'A') => ({
    at: jam(h, m),
    partId,
    menitWajar,
  });
  const cari = (
    scan: ReturnType<typeof s>[],
    extra: Partial<Parameters<typeof diamTanpaCatatan<string>>[0]> = {},
  ) =>
    diamTanpaCatatan<string>({
      produktif: jendelaProduktif(HARI, S1),
      istirahat: istirahatNyata(HARI, S1, IST1),
      berhenti: [],
      lari: [{ dari: jam(6, 0), bersamaan: false }],
      scan,
      sampai: scan[scan.length - 1]!.at,
      ...extra,
    });
  const ringkas = (d: ReturnType<typeof cari>) =>
    d.map((x) => `${x.dari.toTimeString().slice(0, 5)}-${x.sampai.toTimeString().slice(0, 5)}`);

  it('contoh yang disepakati: 27 menit wajar, 73 menit kelebihan 23', () => {
    // 08:27–09:20 = 53 menit, istirahat 09:20–09:30, lalu 20 menit = 73 net.
    const d = cari([s(6, 30), s(7, 0), s(7, 30), s(8, 0), s(8, 27), s(9, 50)]);
    expect(ringkas(d)).toEqual(['09:17-09:20', '09:30-09:50']);
  });

  it('tepat di batas 2× dan kelebihan di bawah 1 menit tidak ditandai', () => {
    expect(cari([s(6, 30), s(7, 20)])).toEqual([]);
    const lewat = { ...s(7, 20), at: new Date(jam(7, 20).getTime() + 50_000) };
    expect(cari([s(6, 30), lewat])).toEqual([]);
  });

  it('line stop yang tercatat tidak ikut dihitung', () => {
    const berhenti = [{ dari: jam(7, 0), sampai: jam(7, 40) }];
    expect(cari([s(6, 30), s(8, 0)], { berhenti })).toEqual([]);
    expect(ringkas(cari([s(6, 30), s(8, 0)]))).toEqual(['07:20-08:00']);
  });

  it('scan pertama dihitung dari awal jam produktif atau START dandori', () => {
    expect(ringkas(cari([s(7, 30)]))).toEqual(['06:55-07:30']);
    expect(cari([s(7, 30)], { lari: [{ dari: jam(7, 0), bersamaan: false }] })).toEqual([]);
  });

  it('kanan/kiri bergantian: jarak antar scan kanan memuat box kiri', () => {
    const scan = [s(6, 30, 20, 'R'), s(6, 50, 20, 'L'), s(7, 10, 20, 'R'), s(7, 30, 20, 'L')];
    expect(cari(scan)).toEqual([]);
  });

  it('tiga box discan sekaligus setelah 75 menit kerja: tidak diam', () => {
    expect(cari([s(6, 30), s(7, 45), s(7, 45), s(7, 46)])).toEqual([]);
  });

  it('kerja lebih cepat dari cycle time tidak menutupi diam sebelumnya', () => {
    const d = cari([s(6, 30), s(8, 0), s(8, 20), s(8, 40), s(9, 0)]);
    expect(ringkas(d)).toEqual(['07:20-08:00']);
  });

  it('mold family: empat box penuh bersamaan, tidak dijumlahkan', () => {
    const lari = [{ dari: jam(6, 0), bersamaan: true }];
    const siklus = (h: number, m: number) =>
      ['A', 'B', 'C', 'D'].map((p) => s(h, m, 50, p));
    const normal = [...siklus(6, 50), ...siklus(7, 40)];
    expect(cari(normal, { lari })).toEqual([]);
    const diam = [...siklus(6, 30), ...siklus(8, 40)]; // 130 menit, batas 100
    expect(ringkas(cari(diam, { lari }))).toEqual(['08:10-08:40']);
  });

  it('sesudah scan terakhir memakai box terakhir, sampai jendela dokumen saja', () => {
    const scan = [s(6, 8, 2), s(6, 40, 2)];
    expect(ringkas(cari(scan, { sampai: jam(6, 20) }))).toEqual(['06:12-06:20']);
  });

  it('cycle time kosong atau qty 0: jaraknya tidak dinilai', () => {
    expect(cari([s(6, 30, null), s(9, 0, null)])).toEqual([]);
    expect(cari([s(6, 30), s(9, 0, null), s(9, 10)])).toEqual([]);
  });

  it('hasilnya disimpan sebagai line stop lalu dihitung ulang: tidak ada diam baru', () => {
    const scan = [s(6, 30), s(8, 27), s(9, 50), s(13, 30)];
    const pertama = cari(scan);
    expect(pertama.length).toBeGreaterThan(0);
    expect(cari(scan, { berhenti: pertama })).toEqual([]);
  });

  it('net time turun persis sebesar diamnya', () => {
    const scan = [s(6, 30), s(8, 0)];
    const keadaan = line1({ jalan: [{ partId: 'A', dari: jam(6, 0) }] });
    const r = rentang(6, 30, 8, 0);
    const tanpa = menitPerPart(r, keadaan).get('A')!;
    const dengan = menitPerPart(r, { ...keadaan, berhenti: cari(scan) }).get('A')!;
    expect([tanpa, dengan]).toEqual([90, 50]);
  });
});

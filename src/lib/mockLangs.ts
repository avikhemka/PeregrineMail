// Browser-mock fixtures for Translate (src/lib/mock.ts `?langs=1`; on by default in `pnpm dev`
// without `?threads=`): a Nepali conversation (with one English reply in it) and a Hindi one,
// newest in the first account's Inbox. `english` is what the mock "model" returns for a
// translation, so the reading view shows real text; `detectMockLanguage` is the mock's stand-in
// for the backend's local detection (src-tauri/src/ai/lang.rs), same labels.

export interface LangFixtureMessage {
  from: "them" | "me";
  html: string;
  english: string;
}

export interface LangFixture {
  key: string;
  subject: string;
  sender: { name: string; email: string };
  messages: LangFixtureMessage[];
}

export const LANG_FIXTURES: LangFixture[] = [
  {
    key: "nepali",
    subject: "भोलिको बैठक र बजेट",
    sender: { name: "Sita Sharma", email: "sita@himalaya-trading.example" },
    messages: [
      {
        from: "them",
        html: "<p>नमस्ते दाइ,</p><p>भोलि बिहान १० बजे बैठक छ। तपाईं आउन सक्नुहुन्छ भने राम्रो हुन्छ। बजेटको बारेमा पनि छलफल गर्नुपर्ने छ।</p><ul><li>नयाँ गोदामको भाडा: रु. २,५०,०००</li><li>ढुवानी खर्च: रु. ८०,०००</li></ul><p>विवरण यहाँ छ: <a href=\"https://himalaya-trading.example/budget\">बजेट फाइल</a></p><p>धन्यवाद,<br>सीता</p>",
        english:
          "Hello brother,\n\nThere is a meeting tomorrow morning at 10. It would be good if you can come. We also need to discuss the budget.\n\n- Rent for the new warehouse: Rs. 2,50,000\n- Transport costs: Rs. 80,000\n\nThe details are here: budget file (https://himalaya-trading.example/budget)\n\nThank you,\nSita",
      },
      {
        from: "me",
        html: "<p>Thanks Sita, 10 works for me. I will bring last quarter's numbers.</p><p>Sam</p>",
        english: "Thanks Sita, 10 works for me. I will bring last quarter's numbers.\n\nSam",
      },
      {
        from: "them",
        html: "<p>ठीक छ दाइ। बैठक कोठा नम्बर ३ मा हुन्छ। म चिया र खाजाको व्यवस्था गर्छु।</p><p>सीता</p>",
        english: "Okay brother. The meeting will be in room number 3. I will arrange tea and snacks.\n\nSita",
      },
    ],
  },
  {
    key: "hindi",
    subject: "बजट समीक्षा के बारे में",
    sender: { name: "Rahul Verma", email: "rahul@dilli-exports.example" },
    messages: [
      {
        from: "them",
        html: "<p>नमस्ते,</p><p>कल सुबह दस बजे बजट समीक्षा की बैठक है। क्या आप आ सकते हैं? हमें आपकी राय चाहिए और नए गोदाम के किराए पर भी बात करनी है।</p><p>धन्यवाद,<br>राहुल</p>",
        english:
          "Hello,\n\nThe budget review meeting is tomorrow morning at ten. Can you come? We need your opinion, and we also have to talk about the rent for the new warehouse.\n\nThank you,\nRahul",
      },
    ],
  },
];

/** The fixture message behind a mock message id (`lang-<key>-<n>:m<k>`), if any. */
export function fixtureMessage(messageId: string): LangFixtureMessage | null {
  const m = /^lang-(\w+)-[^:]+:m(\d+)$/.exec(messageId);
  if (!m) return null;
  return LANG_FIXTURES.find((f) => f.key === m[1])?.messages[Number(m[2])] ?? null;
}

const NEPALI = ["छ", "छन्", "हो", "हुन्छ", "पनि", "तपाईं", "गर्छु", "धन्यवाद", "दाइ", "ठीक", "भोलि", "मा"];
const HINDI = ["है", "हैं", "में", "नहीं", "और", "का", "की", "के", "आप", "क्या", "हमें"];
const EN = new Set("the a an and or of to in on at for is are was be have has i you we it this that thanks thank hi please will can with".split(" "));

/** The mock's local language detection: the script mix, then a few marker words. null: too
 *  short to tell. */
export function detectMockLanguage(text: string): { code: string; name: string; english: boolean } | null {
  const t = text.replace(/https?:\/\/\S+|\S+@\S+|\d[\d,.:/-]*/g, " ");
  const dev = (t.match(/[ऀ-ॿ]/g) ?? []).length;
  const lat = (t.match(/[A-Za-zÀ-ɏ]/g) ?? []).length;
  if (dev + lat < 12) return null;
  if (dev >= lat) {
    const words = t.split(/[^ऀ-ॿ]+/).filter(Boolean);
    const ne = words.filter((w) => NEPALI.includes(w)).length;
    const hi = words.filter((w) => HINDI.includes(w)).length;
    if (ne >= 2 && ne >= hi * 2) return { code: "nep", name: "Nepali", english: false };
    if (hi >= 2 && hi >= ne * 2) return { code: "hin", name: "Hindi", english: false };
    return { code: "nep+hin", name: "Nepali or Hindi", english: false };
  }
  const words = t.toLowerCase().split(/[^a-zÀ-ɏ']+/).filter(Boolean);
  const en = words.filter((w) => EN.has(w)).length;
  if (en * 4 >= words.length) return { code: "eng", name: "English", english: true };
  if (/\b(el|la|los|las|que|por|para|está|reunión)\b/.test(t.toLowerCase())) return { code: "spa", name: "Spanish", english: false };
  return { code: "eng", name: "English", english: true };
}

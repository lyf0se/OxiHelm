/**
 * 纯离线多国随机地址与测试身份生成器（仅用于开发、学习与表单格式验证）。
 * 覆盖 10 个常见国家/地区，零外部网络请求。
 */

export type AddressCountryCode =
  | "us"
  | "gb"
  | "jp"
  | "de"
  | "fr"
  | "ca"
  | "au"
  | "cn"
  | "sg"
  | "hk";

export interface AddressCountryOption {
  code: AddressCountryCode;
  label: string;
}

export interface AddressFieldItem {
  label: string;
  value: string;
}

export interface GeneratedAddressRecord {
  countryCode: AddressCountryCode;
  countryName: string;
  basicFields: AddressFieldItem[];
  addressFields: AddressFieldItem[];
}

export const ADDRESS_COUNTRIES: AddressCountryOption[] = [
  { code: "us", label: "美国" },
  { code: "gb", label: "英国" },
  { code: "jp", label: "日本" },
  { code: "de", label: "德国" },
  { code: "fr", label: "法国" },
  { code: "ca", label: "加拿大" },
  { code: "au", label: "澳大利亚" },
  { code: "cn", label: "中国" },
  { code: "sg", label: "新加坡" },
  { code: "hk", label: "中国香港" },
];

interface CountrySeed {
  label: string;
  stateLabel: string;
  stateFullLabel: string;
  firstNamesM: string[];
  firstNamesF: string[];
  lastNames: string[];
  cnNames: string[];
  streets: string[];
  cities: { city: string; stateCode: string; stateFull: string; zip: () => string; area: string }[];
  phone: (area: string) => string;
  domains: string[];
}

function randInt(min: number, max: number): number {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const arr = new Uint32Array(1);
    crypto.getRandomValues(arr);
    return min + (arr[0] % (max - min + 1));
  }
  return min + Math.floor(Math.random() * (max - min + 1));
}

function pick<T>(items: readonly T[]): T {
  return items[randInt(0, items.length - 1)];
}

function digits(count: number): string {
  let out = "";
  for (let i = 0; i < count; i++) out += String(randInt(0, 9));
  return out;
}

function letters(count: number): string {
  const alpha = "abcdefghijklmnopqrstuvwxyz";
  let out = "";
  for (let i = 0; i < count; i++) out += alpha[randInt(0, alpha.length - 1)];
  return out;
}

function upperLetter(): string {
  const alpha = "ABCDEFGHJKLMNPRSTUVWXYZ";
  return alpha[randInt(0, alpha.length - 1)];
}

const COUNTRY_SEEDS: Record<AddressCountryCode, CountrySeed> = {
  us: {
    label: "美国",
    stateLabel: "州",
    stateFullLabel: "州全称",
    firstNamesM: ["James", "Logan", "Ethan", "Noah", "Lucas", "Carter", "Wyatt", "Owen"],
    firstNamesF: ["Olivia", "Emma", "Sophia", "Chloe", "Hannah", "Grace", "Claire", "Lily"],
    lastNames: ["Hudle", "Miller", "Carter", "Bennett", "Parker", "Brooks", "Hayes", "Foster"],
    cnNames: ["哈德尔", "米勒", "卡特", "贝内特", "帕克", "布鲁克斯", "海耶斯", "福斯特"],
    streets: ["Lynn Avenue", "Maple Street", "Oakwood Drive", "Cedar Lane", "Sunset Blvd", "Pinecrest Ave"],
    cities: [
      { city: "Wausau", stateCode: "WI", stateFull: "Wisconsin", zip: () => `54${digits(3)}`, area: "715" },
      { city: "Austin", stateCode: "TX", stateFull: "Texas", zip: () => `787${digits(2)}`, area: "512" },
      { city: "Seattle", stateCode: "WA", stateFull: "Washington", zip: () => `981${digits(2)}`, area: "206" },
      { city: "Portland", stateCode: "OR", stateFull: "Oregon", zip: () => `972${digits(2)}`, area: "503" },
      { city: "Denver", stateCode: "CO", stateFull: "Colorado", zip: () => `802${digits(2)}`, area: "303" },
    ],
    phone: (area) => `${area}-${randInt(200, 999)}-${digits(4)}`,
    domains: ["example.test", "maildemo.local", "sandbox.invalid"],
  },
  gb: {
    label: "英国",
    stateLabel: "地区",
    stateFullLabel: "郡/国家",
    firstNamesM: ["Oliver", "George", "Arthur", "Harry", "Leo", "Oscar"],
    firstNamesF: ["Amelia", "Isla", "Ava", "Mia", "Freya", "Charlotte"],
    lastNames: ["Clarke", "Turner", "Davies", "Walker", "Wright", "Hughes"],
    cnNames: ["克拉克", "特纳", "戴维斯", "沃克", "赖特", "休斯"],
    streets: ["High Street", "King's Road", "Victoria Lane", "Church Close", "Park Road"],
    cities: [
      { city: "London", stateCode: "LDN", stateFull: "Greater London", zip: () => `SW1A ${randInt(1, 9)}${upperLetter()}${upperLetter()}`, area: "20" },
      { city: "Manchester", stateCode: "MAN", stateFull: "Greater Manchester", zip: () => `M${randInt(1, 9)} ${randInt(1, 9)}${upperLetter()}${upperLetter()}`, area: "161" },
      { city: "Edinburgh", stateCode: "EDH", stateFull: "Scotland", zip: () => `EH${randInt(1, 9)} ${randInt(1, 9)}${upperLetter()}${upperLetter()}`, area: "131" },
      { city: "Bristol", stateCode: "BST", stateFull: "South West England", zip: () => `BS${randInt(1, 8)} ${randInt(1, 9)}${upperLetter()}${upperLetter()}`, area: "117" },
    ],
    phone: (area) => `+44 ${area} ${randInt(7000, 8999)} ${digits(4)}`,
    domains: ["example.co.uk", "maildemo.test", "sandbox.invalid"],
  },
  jp: {
    label: "日本",
    stateLabel: "代码",
    stateFullLabel: "都道府县",
    firstNamesM: ["Haruto", "Sota", "Yuto", "Ren", "Kaito", "Minato"],
    firstNamesF: ["Yui", "Hina", "Aoi", "Sakura", "Mei", "Riko"],
    lastNames: ["Sato", "Suzuki", "Takahashi", "Tanaka", "Watanabe", "Ito"],
    cnNames: ["佐藤", "铃木", "高桥", "田中", "渡边", "伊藤"],
    streets: ["Shibuya 2-chome", "Aoyama 3-chome", "Shinjuku 4-chome", "Ginza 5-chome", "Umeda 1-chome"],
    cities: [
      { city: "Shibuya-ku", stateCode: "13", stateFull: "Tokyo (东京都)", zip: () => `150-00${digits(2)}`, area: "3" },
      { city: "Osaka-shi", stateCode: "27", stateFull: "Osaka (大阪府)", zip: () => `530-00${digits(2)}`, area: "6" },
      { city: "Kyoto-shi", stateCode: "26", stateFull: "Kyoto (京都府)", zip: () => `604-80${digits(2)}`, area: "75" },
      { city: "Yokohama-shi", stateCode: "14", stateFull: "Kanagawa (神奈川县)", zip: () => `220-00${digits(2)}`, area: "45" },
    ],
    phone: (area) => `+81 ${area}-${randInt(3000, 6999)}-${digits(4)}`,
    domains: ["example.jp", "maildemo.test", "sandbox.invalid"],
  },
  de: {
    label: "德国",
    stateLabel: "州代码",
    stateFullLabel: "联邦州",
    firstNamesM: ["Lukas", "Leon", "Finn", "Jonas", "Felix", "Paul"],
    firstNamesF: ["Mia", "Emma", "Hannah", "Sofia", "Lina", "Lea"],
    lastNames: ["Mueller", "Schmidt", "Schneider", "Fischer", "Weber", "Wagner"],
    cnNames: ["米勒", "施密特", "施耐德", "费舍尔", "韦伯", "瓦格纳"],
    streets: ["Berliner Strasse", "Hauptstrasse", "Friedrichstrasse", "Lindenweg", "Schillerstrasse"],
    cities: [
      { city: "Berlin", stateCode: "BE", stateFull: "Berlin", zip: () => `101${digits(2)}`, area: "30" },
      { city: "Munich", stateCode: "BY", stateFull: "Bavaria", zip: () => `803${digits(2)}`, area: "89" },
      { city: "Hamburg", stateCode: "HH", stateFull: "Hamburg", zip: () => `200${digits(2)}`, area: "40" },
      { city: "Frankfurt", stateCode: "HE", stateFull: "Hesse", zip: () => `603${digits(2)}`, area: "69" },
    ],
    phone: (area) => `+49 ${area} ${randInt(200000, 899999)}`,
    domains: ["example.de", "maildemo.test", "sandbox.invalid"],
  },
  fr: {
    label: "法国",
    stateLabel: "大区码",
    stateFullLabel: "大区名称",
    firstNamesM: ["Gabriel", "Leo", "Raphael", "Louis", "Lucas", "Hugo"],
    firstNamesF: ["Louise", "Jade", "Ambre", "Alba", "Emma", "Rose"],
    lastNames: ["Martin", "Bernard", "Dubois", "Thomas", "Robert", "Petit"],
    cnNames: ["马丁", "贝尔纳", "迪布瓦", "托马斯", "罗贝尔", "佩蒂"],
    streets: ["Rue de Rivoli", "Avenue Victor Hugo", "Rue Pasteur", "Boulevard Voltaire", "Rue Lafayette"],
    cities: [
      { city: "Paris", stateCode: "IDF", stateFull: "Ile-de-France", zip: () => `750${randInt(10, 20)}`, area: "1" },
      { city: "Lyon", stateCode: "ARA", stateFull: "Auvergne-Rhone-Alpes", zip: () => `6900${randInt(1, 9)}`, area: "4" },
      { city: "Marseille", stateCode: "PAC", stateFull: "Provence-Alpes-Cote d'Azur", zip: () => `1300${randInt(1, 9)}`, area: "4" },
      { city: "Bordeaux", stateCode: "NAQ", stateFull: "Nouvelle-Aquitaine", zip: () => `330${digits(2)}`, area: "5" },
    ],
    phone: (area) => `+33 ${area} ${randInt(10, 89)} ${randInt(10, 89)} ${randInt(10, 89)} ${randInt(10, 89)}`,
    domains: ["example.fr", "maildemo.test", "sandbox.invalid"],
  },
  ca: {
    label: "加拿大",
    stateLabel: "省代码",
    stateFullLabel: "省全称",
    firstNamesM: ["Liam", "Noah", "Jackson", "Lucas", "Benjamin", "Logan"],
    firstNamesF: ["Olivia", "Charlotte", "Amelia", "Chloe", "Maya", "Sophia"],
    lastNames: ["Tremblay", "Roy", "Gagnon", "Lee", "Wilson", "Campbell"],
    cnNames: ["特伦布莱", "罗伊", "加尼翁", "李", "威尔逊", "坎贝尔"],
    streets: ["Yonge Street", "Queen Street W", "Robson Street", "Jasper Avenue", "Bloor Street"],
    cities: [
      { city: "Toronto", stateCode: "ON", stateFull: "Ontario", zip: () => `M5${upperLetter()} ${randInt(1, 9)}${upperLetter()}${randInt(1, 9)}`, area: "416" },
      { city: "Vancouver", stateCode: "BC", stateFull: "British Columbia", zip: () => `V6${upperLetter()} ${randInt(1, 9)}${upperLetter()}${randInt(1, 9)}`, area: "604" },
      { city: "Montreal", stateCode: "QC", stateFull: "Quebec", zip: () => `H3${upperLetter()} ${randInt(1, 9)}${upperLetter()}${randInt(1, 9)}`, area: "514" },
      { city: "Calgary", stateCode: "AB", stateFull: "Alberta", zip: () => `T2${upperLetter()} ${randInt(1, 9)}${upperLetter()}${randInt(1, 9)}`, area: "403" },
    ],
    phone: (area) => `${area}-${randInt(200, 999)}-${digits(4)}`,
    domains: ["example.ca", "maildemo.test", "sandbox.invalid"],
  },
  au: {
    label: "澳大利亚",
    stateLabel: "州代码",
    stateFullLabel: "州全称",
    firstNamesM: ["Oliver", "Noah", "Jack", "William", "Henry", "Cooper"],
    firstNamesF: ["Charlotte", "Isla", "Amelia", "Mia", "Grace", "Willow"],
    lastNames: ["Smith", "Jones", "Williams", "Brown", "Taylor", "Anderson"],
    cnNames: ["史密斯", "琼斯", "威廉姆斯", "布朗", "泰勒", "安德森"],
    streets: ["George Street", "Collins Street", "Queen Street", "King William St", "Murray Street"],
    cities: [
      { city: "Sydney", stateCode: "NSW", stateFull: "New South Wales", zip: () => `20${digits(2)}`, area: "2" },
      { city: "Melbourne", stateCode: "VIC", stateFull: "Victoria", zip: () => `30${digits(2)}`, area: "3" },
      { city: "Brisbane", stateCode: "QLD", stateFull: "Queensland", zip: () => `40${digits(2)}`, area: "7" },
      { city: "Perth", stateCode: "WA", stateFull: "Western Australia", zip: () => `60${digits(2)}`, area: "8" },
    ],
    phone: (area) => `+61 ${area} ${randInt(8000, 9999)} ${digits(4)}`,
    domains: ["example.com.au", "maildemo.test", "sandbox.invalid"],
  },
  cn: {
    label: "中国",
    stateLabel: "行政码",
    stateFullLabel: "省/直辖市",
    firstNamesM: ["浩然", "明远", "宇轩", "泽宇", "博文", "子墨"],
    firstNamesF: ["雨桐", "欣怡", "若汐", "诗涵", "雅琪", "安然"],
    lastNames: ["陈", "林", "张", "李", "王", "周", "吴", "徐"],
    cnNames: ["陈浩然", "林雨桐", "张明远", "李欣怡", "王宇轩", "周若汐", "吴泽宇", "徐诗涵"],
    streets: ["建国路", "科技园南路", "南京西路", "天府大道北段", "文三路", "中山大道"],
    cities: [
      { city: "北京市朝阳区", stateCode: "BJ", stateFull: "北京市", zip: () => `1000${digits(2)}`, area: "138" },
      { city: "上海市静安区", stateCode: "SH", stateFull: "上海市", zip: () => `2000${digits(2)}`, area: "139" },
      { city: "深圳市南山区", stateCode: "GD", stateFull: "广东省", zip: () => `5180${digits(2)}`, area: "186" },
      { city: "杭州市西湖区", stateCode: "ZJ", stateFull: "浙江省", zip: () => `3100${digits(2)}`, area: "158" },
      { city: "成都市高新区", stateCode: "SC", stateFull: "四川省", zip: () => `6100${digits(2)}`, area: "177" },
    ],
    phone: (area) => `${area}-${digits(4)}-${digits(4)}`,
    domains: ["example.test", "demo.local", "sandbox.invalid"],
  },
  sg: {
    label: "新加坡",
    stateLabel: "区号",
    stateFullLabel: "国家/区域",
    firstNamesM: ["Wei Ming", "Ryan", "Ethan", "Jun Jie", "Daniel", "Marcus"],
    firstNamesF: ["Chloe", "Rachel", "Xin Yi", "Hannah", "Grace", "Valerie"],
    lastNames: ["Tan", "Lim", "Lee", "Ng", "Ong", "Wong"],
    cnNames: ["陈伟明", "林瑞恩", "李俊杰", "黄欣怡", "王佳欣", "郑雅婷"],
    streets: ["Orchard Road", "Marina Boulevard", "Raffles Quay", "Bugis Street", "Jurong Gateway Rd"],
    cities: [
      { city: "Central Area", stateCode: "SG", stateFull: "Singapore", zip: () => `0${randInt(1, 9)}${digits(4)}`, area: "8" },
      { city: "Tampines", stateCode: "SG", stateFull: "East Region", zip: () => `52${digits(4)}`, area: "9" },
      { city: "Jurong East", stateCode: "SG", stateFull: "West Region", zip: () => `60${digits(4)}`, area: "8" },
    ],
    phone: (area) => `+65 ${area}${digits(3)} ${digits(4)}`,
    domains: ["example.sg", "maildemo.test", "sandbox.invalid"],
  },
  hk: {
    label: "中国香港",
    stateLabel: "地区码",
    stateFullLabel: "区域",
    firstNamesM: ["Ka Ming", "Chi Hang", "Jason", "Kevin", "Ho Yin", "Marcus"],
    firstNamesF: ["Wing Yan", "Sze Nga", "Kelly", "Amy", "Tsz Ching", "Iris"],
    lastNames: ["Chan", "Cheung", "Lau", "Ho", "Yip", "Kwok"],
    cnNames: ["陈家明", "张志恒", "刘咏欣", "何思雅", "叶浩然", "郭芷晴"],
    streets: ["Nathan Road", "Queen's Road Central", "Des Voeux Road", "Canton Road", "Hennessy Road"],
    cities: [
      { city: "Central", stateCode: "HKI", stateFull: "Hong Kong Island (香港岛)", zip: () => "999077", area: "6" },
      { city: "Tsim Sha Tsui", stateCode: "KLN", stateFull: "Kowloon (九龙)", zip: () => "999077", area: "9" },
      { city: "Sha Tin", stateCode: "NT", stateFull: "New Territories (新界)", zip: () => "999077", area: "5" },
    ],
    phone: (area) => `+852 ${area}${digits(3)} ${digits(4)}`,
    domains: ["example.hk", "maildemo.test", "sandbox.invalid"],
  },
};

const HAIR_COLORS = ["Black", "Brown", "Blonde", "Auburn", "Gray", "Chestnut"] as const;

/** 根据国家/地区代码生成一套纯离线随机地址与基础资料。 */
export function generateRandomAddress(countryCode: AddressCountryCode): GeneratedAddressRecord {
  const seed = COUNTRY_SEEDS[countryCode] ?? COUNTRY_SEEDS.us;
  const isFemale = randInt(0, 1) === 0;
  const lastName = pick(seed.lastNames);
  const firstName = isFemale ? pick(seed.firstNamesF) : pick(seed.firstNamesM);
  const isCn = countryCode === "cn";
  const fullName = isCn ? `${lastName}${firstName}` : `${firstName} ${lastName}`;
  const cnName = isCn ? fullName : pick(seed.cnNames);
  const gender = isFemale ? "Female" : "Male";
  const title = isFemale ? pick(["Ms.", "Mrs."]) : "Mr.";
  const month = String(randInt(1, 12)).padStart(2, "0");
  const day = String(randInt(1, 28)).padStart(2, "0");
  const year = String(randInt(1978, 2005));
  const birthday = `${month}/${day}/${year}`;
  const hair = pick(HAIR_COLORS);

  const cityInfo = pick(seed.cities);
  const streetNum = randInt(10, 9980);
  const street = isCn ? `${pick(seed.streets)} ${streetNum} 号` : `${streetNum} ${pick(seed.streets)}`;
  const zip = cityInfo.zip();
  const phone = seed.phone(cityInfo.area);
  const email = `${letters(randInt(7, 10))}@${pick(seed.domains)}`;

  return {
    countryCode,
    countryName: seed.label,
    basicFields: [
      { label: "全名", value: fullName },
      { label: "中文名", value: cnName },
      { label: "性别", value: gender },
      { label: "生日", value: birthday },
      { label: "Title", value: title },
      { label: "头发颜色", value: hair },
    ],
    addressFields: [
      { label: "街道", value: street },
      { label: "城市", value: cityInfo.city },
      { label: seed.stateLabel, value: cityInfo.stateCode },
      { label: seed.stateFullLabel, value: cityInfo.stateFull },
      { label: "邮编", value: zip },
      { label: "电话号码", value: phone },
      { label: "临时邮箱", value: email },
    ],
  };
}

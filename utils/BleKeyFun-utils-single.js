/**
 * 蓝牙控车全链路（单文件）
 * 对外：sendData(idc, pwd, sendType, onState, onReceive) / releaseBle() / DEFAULT_BLUETOOTH_STATE
 *
 * 分区：① 字节与十六进制  ② 日志  ③ 系统信息  ④ 指令构建  ⑤ 回帧解析  ⑥ 控制器
 * 命名约定：
 *   handleXxx 事件回调    ensureXxx 前置准备    buildXxx 构造数据
 *   emitXxx   对外回传    isXxx     布尔判断    xxxHex   十六进制串
 *   hexToXxx / bufferToXxx / stringToBytes / shortToBytes / intToBytes / bytesToXxx
 *   双字节、四字节接口统一用 bigEndian 表示字节序（true = 高位在前）
 */

/* ========================= ① 字节与十六进制 ========================= */

const hexToBytes     = (hex = '') => (String(hex).match(/[\da-f]{2}/gi) || []).map((h) => parseInt(h, 16))
const hexToBuffer    = (hex = '') => new Uint8Array(hexToBytes(hex))
const bufferToHex    = (buffer) => (buffer ? Array.from(new Uint8Array(buffer), (b) => b.toString(16).padStart(2, '0')).join('') : '')
const bufferToString = (buffer) => (buffer ? Array.from(new Uint8Array(buffer), (b) => String.fromCharCode(b)).join('') : '')

/** 字符串 → 字节数组（按 UTF-16 码元拆成 1~2 字节） */
const stringToBytes = (str = '') => {
  const bytes = []
  for (const char of String(str)) {
    const cur = []
    let code = char.charCodeAt(0)
    do {
      cur.unshift(code & 0xff)
      code >>= 8
    } while (code)
    bytes.push(...cur)
  }
  return bytes
}

/** 双字节，bigEndian 为 true 时高位在前 */
const shortToBytes = (value, bigEndian) => {
  const bytes = [value & 0xff, (value >> 8) & 0xff]
  return bigEndian ? bytes.reverse() : bytes
}

/** 四字节，bigEndian 为 true 时高位在前 */
const intToBytes = (value, bigEndian) => {
  const bytes = [0, 8, 16, 24].map((offset) => (value >> offset) & 0xff)
  return bigEndian ? bytes.reverse() : bytes
}

/** 按字节序把字节数组读成数值 */
const readShort = (bytes, bigEndian) => {
  if (bytes == null) return 0
  let value = 0
  for (const byte of bigEndian ? bytes : Array.from(bytes).reverse()) value = (value << 8) | (byte & 0xff)
  return value
}

/** 四字节度分格式 → 经纬度数值 */
const coordinateToDecimal = (bytes, start) => {
  const minutePart = (bytes[start + 1] & 0xff) +
    (bytes[start + 2] & 0xff) / 100 +
    (bytes[start + 3] & 0xff) / 10000
  return (bytes[start] & 0xff) + minutePart / 60
}

/** CRC16 查表法 */
const calcCrc = (crcTable, bytes, start, length) => {
  let crc = 0xffff
  for (let i = 0; i < length; i += 1) crc = (crc >>> 8) ^ crcTable[(crc ^ bytes[start + i]) & 0xff]
  return crc
}

/** 组帧：包头 + 长度 + 内容 + CRC（CRC 低位在前，长度高位在前） */
const buildCrcFrame = (crcTable, content, header) => {
  const crcBytes = shortToBytes(calcCrc(crcTable, content, 0, content.length), false)
  return header.concat(shortToBytes(content.length + crcBytes.length, true), content, crcBytes)
}

/** 取 App 全局数据（运行时取，避免模块加载时 getApp 尚未就绪） */
const globalData = () => {
  const app = typeof getApp === 'function' ? getApp() : null
  return (app && app.globalData) || {}
}

const crcTable  = () => globalData().CRC_TABLE_XW || []
const headerBytes = () => globalData().header || []

/* ============================= ② 日志 ============================= */

const MAX_LOG_LENGTH = 5120
const KEEP_FROM      = 4096

const pad2 = (value) => String(value).padStart(2, '0')

/** 当前时间前缀，如 12-24 17:36:36 123 */
const timestamp = () => {
  const now = new Date()
  return `${pad2(now.getMonth() + 1)}-${pad2(now.getDate())} ${pad2(now.getHours())}:${pad2(now.getMinutes())}:${pad2(now.getSeconds())} ${now.getMilliseconds()}`
}

/** 追加写入本地日志，超出上限时截断旧内容 */
const writeLog = (text) => {
  try {
    const history = uni.getStorageSync('log') || ''
    const data = history + text
    uni.setStorageSync('log', data.length > MAX_LOG_LENGTH ? data.substring(KEEP_FROM) : data)
  } catch (err) {
    console.error('写入日志失败', err)
  }
}

/** 打日志：tag 为位置或动作，msg 为可选附加内容 */
const log = (tag, msg) => {
  if (msg === undefined) console.log(tag)
  else console.log(tag, msg)
  writeLog(`${timestamp()} ${msg === undefined ? tag : `${tag} ${msg}`}\n`)
}

/* =========================== ③ 系统信息 =========================== */

/** success 与 complete 都会回调，调用方按需取一个 */
const getSystemInfo = (onSuccess, onComplete) => uni.getSystemInfo({ success: onSuccess, complete: onComplete })

/* =========================== ④ 指令构建 =========================== */

/**
 * 帧结构：包头(2) + 长度(2) + [流水号(2) + 命令标识(2) + 业务内容 + 时间戳(4)] + CRC(2)
 * 命名约定：对外指令统一为 xxxCmd，命令标识统一放在 CMD_IDENTIFIER
 */

/** 命令标识 */
const CMD_IDENTIFIER = {
  control  : [0x0a, 0x01],
  state    : [0x0a, 0x06],
  carInfo  : [0x02, 0x98],
  vin      : [0x02, 0x9a],
  oil      : [0x02, 0x0a],
  tire     : [0x02, 0x1a],
  carMaint : [0x02, 0x2a],
  devMaint : [0x02, 0x3a],
  devParam : [0x02, 0x4a],
  gps      : [0x02, 0x43],
  reply    : [0x60, 0x01],
}

/** 最后一次发送的流水号，供解析侧比对 */
let lastSerial = 0

/** 自增流水号（1 ~ 65534），返回高位在前的两字节 */
const nextSerial = () => {
  let serial = 0
  try {
    serial = ((Number(uni.getStorageSync('serial-num')) || 0) + 1) % 65535
  } catch (err) {
    serial = 0
  }
  lastSerial = serial
  try {
    uni.setStorageSync('serial-num', serial)
  } catch (err) {
    serial = 0
  }
  return shortToBytes(serial, true)
}

/** 组装一帧完整报文 */
const buildFrame = (identifier, middle = [], withTime = true) => {
  const content = nextSerial().concat(identifier, middle)
  if (withTime) content.push(...intToBytes(Date.now() / 1000, true))
  return bufferToHex(buildCrcFrame(crcTable(), content, headerBytes()))
}

/** 只带命令标识的读指令 */
const fixedCmd = (identifier) => () => buildFrame(identifier)

/** 控制指令：密文 + 长度 + 指令码 */
const controlCmd = (cmd, cipherText) => {
  const command = stringToBytes(cmd)
  return buildFrame(CMD_IDENTIFIER.control, hexToBytes(cipherText).concat([command.length], command))
}

/** 通用应答 6001，不带时间戳 */
const replyCmd = (serial) => buildFrame(CMD_IDENTIFIER.reply, shortToBytes(serial || 0, true).concat([0x00]), false)

const gpsCmd      = () => buildFrame(CMD_IDENTIFIER.gps, [], false)
const stateCmd    = fixedCmd(CMD_IDENTIFIER.state)
const carInfoCmd  = fixedCmd(CMD_IDENTIFIER.carInfo)
const vinCmd      = fixedCmd(CMD_IDENTIFIER.vin)
const oilCmd      = fixedCmd(CMD_IDENTIFIER.oil)
const tireCmd     = fixedCmd(CMD_IDENTIFIER.tire)
const carMaintCmd = fixedCmd(CMD_IDENTIFIER.carMaint)
const devMaintCmd = fixedCmd(CMD_IDENTIFIER.devMaint)
const devParamCmd = fixedCmd(CMD_IDENTIFIER.devParam)

/* =========================== ⑤ 回帧解析 =========================== */

/**
 * 设备回帧解析：粘包拆分 → CRC 校验 → 按命令标识分发 → 业务字段解析
 * 对外：filterOnePage(新增字节 | null) / receiveData(完整帧, 上次控制指令, 指令表, 回调)
 * 命名约定：offset 为帧内偏移量，xxxByte 为单字节，readUint 按大端读取多字节
 */

const HEADER    = 0x7e
const MAX_CACHE = 4096

let cache = []

/** 帧长度合法且 CRC 校验通过；CRC 表未就绪时不做校验，避免整批丢帧 */
const isFrameOk = (frame) => {
  const table = crcTable()
  if (!table.length) return true
  return calcCrc(table, frame, 4, frame.length - 6) === readShort(frame.slice(-2), false)
}

/**
 * 从缓存里取出一个完整帧
 * @param {Array<Number>|null} content 本次收到的字节；传 null 表示只取缓存
 * @returns {Array<Number>|null} 完整帧，取不到返回 null
 */
const filterOnePage = (content) => {
  if (content) cache = cache.concat(content)
  if (cache.length > MAX_CACHE) cache = cache.slice(-MAX_CACHE)

  while (cache.length >= 4) {
    const start = cache.indexOf(HEADER)
    if (start < 0) {
      cache = []
      return null
    }
    if (start > 0) cache = cache.slice(start)
    if (cache.length < 4) return null

    const total = 4 + readShort(cache.slice(2, 4), true)
    if (cache.length < total) return null

    const frame = cache.slice(0, total)
    if (isFrameOk(frame)) {
      cache = cache.slice(total)
      return frame
    }
    // 坏帧丢一个字节后继续找下一个包头，避免脏数据长期滞留
    cache = cache.slice(1)
  }
  return null
}

/** 大端读取指定字节数的无符号数，越界按 0 处理 */
const readUint = (bytes, offset, size) => {
  let value = 0
  for (let i = 0; i < size; i += 1) value = value * 256 + ((bytes[offset + i] || 0) & 0xff)
  return value
}

/** 三态字段：标志 0x01 读值、0x02 为 -1、0x03 为 -2、其余空串 */
const readTriState = (bytes, offset, size) => {
  switch (bytes[offset]) {
    case 0x01: return readUint(bytes, offset + 1, size)
    case 0x02: return -1
    case 0x03: return -2
    default: return ''
  }
}

/** 统一解析结果结构（字段名 serilalOBDNum 为历史拼写，主模块在用，勿改） */
const parseResult = (controlType, serilalOBDNum, result, reply) => ({ controlType, serilalOBDNum, result, reply })

/* --------------------------- 控制结果 --------------------------- */

/** 控制成功文案：键名与主模块 CONTROL_CMDS 一一对应 */
const CONTROL_SUCCESS_TEXT = {
  CONTROL_OPEN_DOOR_POWER    : '开门+上电 成功',
  CONTROL_OPEN_DOOR          : '开门 成功',
  CONTROL_CLOSE_DOOR         : '锁门 成功',
  CONTROL_CLOSE_DOOR_OUTAGE  : '锁门+断电 成功',
  CONTROL_REMOTE_LOOK_FOR_CAR: '鸣笛 成功',
  CONTROL_RELEASECAR         : '上电 成功',
  CONTROL_CATCHCAR           : '断电 成功',
}

/** 控制失败文案：按设备返回的结果码 */
const CONTROL_FAIL_TEXT = {
  0x01: '设备忙!',
  0x02: '不支持当前指令!',
  0x04: '时间不一致!',
  0x06: '无效授权',
  0x19: 'ON状态不执行!',
  0x1a: '车辆已被原车接管,请拨掉钥匙重试!',
  0x1b: '锁车失败(门未关)!',
  0x1c: '前置动作失败!',
  0x1d: '关锁失败,请重试!',
  0x1e: '开锁失败,请重试!',
  0x38: '控制失败,请关闭车灯和ACC!',
}

const parseControlResult = (lastControlCmd, resultCode) => {
  if (resultCode !== 0x00) return CONTROL_FAIL_TEXT[resultCode] || `控制失败(代码:${resultCode}),请重试!`
  return CONTROL_SUCCESS_TEXT[CONTROL_KEY_BY_CMD.get(lastControlCmd)] || '成功'
}

/* ----------------------------- GPS ----------------------------- */

const parseGps = (bytes) => ({
  Longitude : coordinateToDecimal(bytes, 13),
  Latitude  : coordinateToDecimal(bytes, 17),
  Speed     : readUint(bytes, 21, 2) / 10,
  Direction : readUint(bytes, 23, 1),
  Altitude  : Math.min(30000, readUint(bytes, 24, 2)),
  SalState  : -1,
  BindState : readUint(bytes, 26, 1),
  SalCount  : readUint(bytes, 27, 1),
})

/* -------------------------- 电量里程 -------------------------- */

/** 字段表：[输出字段, 数值字节数]，标志字节每段占 1 字节 */
const MILE_FIELDS = [
  ['RemainBattery', 1],
  ['MileRange', 2],
  ['TotalMileage', 4],
  ['Rpm', 2],
  ['Speed', 2],
]

const parseMileRange = (bytes) => {
  const result = {}
  let offset = 10
  for (const [key, size] of MILE_FIELDS) {
    result[key] = readTriState(bytes, offset, size)
    offset += size + 1
  }
  result.CmdID = readUint(bytes, offset, 4)
  return result
}

/* ----------------------------- VIN ----------------------------- */

const parseVin = (bytes) => {
  const vinBytes = bytes.slice(8, 25)
  const valid = vinBytes.length === 17 && vinBytes.some((byte) => byte)
  return { VIN: valid ? bufferToString(bytes).slice(8, 25).toUpperCase() : -1 }
}

/* ----------------------------- 油量 ----------------------------- */

const parseOil = (bytes) => {
  const result = {}
  const oilByte = readUint(bytes, 16, 1)

  if (bytes[13] === 0x01) {
    if (oilByte === 0xff) {
      result.OilPst = -1
      result.OilVal = -1
    } else if (oilByte === 0x01) {
      result.OilPst = readUint(bytes, 20, 1)
      result.OilVal = -1
    } else if (oilByte === 0x00) {
      result.OilPst = -1
      result.OilVal = readUint(bytes, 17, 4) / 1000
    }
  } else if (bytes[13] === 0x02) {
    if (oilByte === 0x01) {
      result.OilPst = readUint(bytes, 20, 1)
      result.OilVal = readUint(bytes, 24, 4) / 1000
    } else if (oilByte === 0x00) {
      result.OilPst = readUint(bytes, 27, 1)
      result.OilVal = readUint(bytes, 17, 4) / 1000
    }
  }
  return result
}

/* ----------------------------- 胎压 ----------------------------- */

const parseTire = (bytes) => {
  const result = {}
  if (bytes[13] !== 0x01) return result

  if (bytes[16] === 0x01) {
    result.TireSta = '支持胎压'
    result.LFTire = readUint(bytes, 17, 1) / 10
    result.RFTire = readUint(bytes, 18, 1) / 10
    result.LRTire = readUint(bytes, 19, 1) / 10
    result.RRTire = readUint(bytes, 20, 1) / 10
  } else if (bytes[16] === 0x00) {
    result.TireSta = '不支持胎压'
    result.LFTire = -1
    result.RFTire = -1
    result.LRTire = -1
    result.RRTire = -1
  }
  return result
}

/* -------------------------- 保养参数 -------------------------- */

/**
 * 保养字段表（原车 / 设备两套共用读取逻辑）
 * keys 两个字段表示「大 / 小」两个 2 字节值；一个字段表示 1 字节值
 * step 为该段总步长（标志 1 字节 + 数值 + 可能的保留字节）
 * scale 为数值换算系数；bigAlwaysMinus 表示大值恒为 -1（剩余值只有小值有效）
 */
const CAR_MAINT_FIELDS = [
  { keys: ['BigSetMainDate', 'SmallSetMainDate'], step: 5 },
  { keys: ['BigSetMainMile', 'SmallSetMainMile'], step: 5, scale: 100 },
  { keys: ['MainSetOil'], step: 2, scale: 100 / 256 },
  { keys: ['BigRunMainDate', 'SmallRunMainDate'], step: 5 },
  { keys: ['BigRunMainMile', 'SmallRunMainMile'], step: 5, scale: 100 },
  { keys: ['MainRunOil'], step: 2 },
  { keys: ['BigRemMainDate', 'SmallRemMainDate'], step: 5, bigAlwaysMinus: true },
  { keys: ['BigRemMainMile', 'SmallRemMainMile'], step: 5, scale: 100, bigAlwaysMinus: true },
  { keys: ['MainRemOil'], step: 2 },
]

const DEV_MAINT_FIELDS = [
  { keys: ['BigMainDate', 'SmallMainDate'], step: 5 },
  { keys: ['BigMainMile', 'SmallMainMile'], step: 5, scale: 100 },
  { keys: ['MainOil'], step: 3, scale: 100 / 256 },
]

/** 按字段表读取一组保养参数 */
const readMaintFields = (bytes, fields, start) => {
  const result = {}
  let offset = start

  for (const field of fields) {
    const { keys, step, scale = 1, bigAlwaysMinus = false } = field
    const size = keys.length > 1 ? 2 : 1
    if (bytes[offset] === 0x01) {
      keys.forEach((key, index) => {
        const minus = bigAlwaysMinus && index === 0
        result[key] = minus ? -1 : readUint(bytes, offset + 1 + index * size, size) * scale
      })
    } else {
      keys.forEach((key) => { result[key] = -1 })
    }
    offset += step
  }
  return result
}

const parseCarMaint = (bytes) => (bytes[13] === 0x01 ? readMaintFields(bytes, CAR_MAINT_FIELDS, 16) : {})

const DEV_STATUS_TEXT = { 0x01: '准备执行', 0x00: '初始化', 0x02: '执行完毕' }

const parseDevMaint = (bytes) => {
  if (bytes[13] !== 0x01) return {}
  const result = readMaintFields(bytes, DEV_MAINT_FIELDS, 16)
  const offset = 16 + DEV_MAINT_FIELDS.reduce((sum, field) => sum + field.step, 0)
  result.Dev = DEV_STATUS_TEXT[bytes[offset]] || -1
  return result
}

/* ------------------------ 车型特殊参数 ------------------------ */

const parseDevParam = (bytes) => ({
  SPReady : readUint(bytes, 16, 1),
  SPType  : readUint(bytes, 17, 1),
  fourdoor: readUint(bytes, 18, 1),
  keynum  : readUint(bytes, 19, 1),
})

/* ---------------------------- 调试 ---------------------------- */

const DEBUG_TYPE_TEXT = {
  0x00: '复位指令',
  0x01: '修改IDC指令',
  0x03: '匹配模式指令',
  0x04: '复合修改指令',
  0xa0: '设置保养时间里程百分比参数',
  0xa1: '设置保养执行参数',
  0xf0: 'CAN数据透传',
}
const DEBUG_SWITCH_TEXT = { 0x01: '成功', 0x00: '失败' }
const DEBUG_IP_TEXT     = { 0x01: 'ZXT IP', 0x02: 'SZ IP', 0x03: 'HL IP' }
const DEBUG_3V3_TEXT    = { 0x01: '3V3打开成功', 0x00: '3V3关闭成功' }

const parseDebug = (bytes) => {
  const result = {}
  const typeByte = bytes[8]
  const stateByte = bytes[9]

  if (typeByte === 0x02) {
    if (stateByte === 0x01) {
      result.DebugType = '修改IP指令'
      result.DebugRes = '成功'
    } else if ((stateByte & 0xf0) === 0xf0) {
      result.DebugType = '查询IP指令'
      const ipText = DEBUG_IP_TEXT[stateByte & 0x0f]
      if (ipText) result.DebugRes = ipText
    } else {
      result.DebugType = '失败'
      result.DebugRes = '失败'
    }
    return result
  }

  if (typeByte === 0xf0) {
    result.DebugType = DEBUG_TYPE_TEXT[0xf0]
    result.DebugRes = DEBUG_SWITCH_TEXT[stateByte] || '失败'
    if (stateByte === 0x01) {
      let offset = 10
      result.DebugRLen = readUint(bytes, offset, 1)
      offset += 1
      result.DebugRIDArray = intToBytes(readUint(bytes, offset, 4), true)
      result.DebugRID = bufferToHex(result.DebugRIDArray).toUpperCase()
      offset += 4
      result.DebugRDataArray = bytes.slice(offset, offset + result.DebugRLen)
      result.DebugRData = bufferToHex(result.DebugRDataArray).toUpperCase()
    }
    return result
  }

  if (typeByte === 0x03) {
    result.DebugType = DEBUG_TYPE_TEXT[0x03]
    result.DebugRes = DEBUG_3V3_TEXT[stateByte] || '失败'
    return result
  }

  const typeText = DEBUG_TYPE_TEXT[typeByte]
  if (!typeText) return result
  result.DebugType = typeText
  result.DebugRes = DEBUG_SWITCH_TEXT[stateByte] || '失败'
  return result
}

/* -------------------------- 车辆状态 -------------------------- */

/** 从状态帧里拆出总里程与灯光 / 车门 / 其他三组状态字节 */
const parseStatusRaw = (bytes) => {
  const result = [readUint(bytes, 10, 4)]
  let offset = 14
  const count = readUint(bytes, offset, 1)
  offset += 1
  if (count < 3) return result

  const slots = { 1: 1, 2: 2, 3: 3 }
  for (let i = 0; i < count; i += 1) {
    const type = readUint(bytes, offset, 1)
    offset += 1
    const length = readUint(bytes, offset, 1)
    const slot = slots[type]
    if (slot && length >= (type === 3 ? 3 : 2)) {
      result[slot] = bytes.slice(offset + 1, offset + 1 + length)
    }
    offset += 1 + length
  }
  return result
}

/**
 * 状态位表：[输出字段, 字节下标, 支持位掩码, 状态位掩码]
 * 每个状态占 2 位：低位表示是否支持，高位表示开关
 */
const LIGHT_FIELDS = [
  ['shikuoLightValue', 0, 0x40, 0x80],
  ['dippedHeadlightValue', 0, 0x10, 0x20],
  ['highbeamValue', 0, 0x04, 0x08],
  ['foglightValue', 0, 0x01, 0x02],
  ['rightflashValue', 1, 0x40, 0x80],
  ['leftflashValue', 1, 0x10, 0x20],
  ['dangerflashValue', 1, 0x04, 0x08],
  ['faultlightValue', 1, 0x01, 0x02],
]

const DOOR_FIELDS = [
  ['rearRightValue', 0, 0x40, 0x80],
  ['rearLeftValue', 0, 0x10, 0x20],
  ['frontRightValue', 0, 0x04, 0x08],
  ['frontLeftValue', 0, 0x01, 0x02],
  ['bootValue', 1, 0x40, 0x80],
  ['engineValue', 1, 0x10, 0x20],
  ['accValue', 1, 0x04, 0x08],
  ['onValue', 1, 0x01, 0x02],
]

const OTHER_FIELDS = [
  ['beltValue', 0, 0x40, 0x80],
  ['handbreakValue', 0, 0x04, 0x08],
  ['footbreakValue', 0, 0x01, 0x02],
  ['hoodValue', 1, 0x01, 0x02],
  ['ZVValue', 4, 0x10, 0x20],
  ['catchcarValue', 4, 0x04, 0x08],
  ['chargeValue', 4, 0x01, 0x02],
  ['chargefastValue', 5, 0x40, 0x80],
  ['chargeslowValue', 5, 0x10, 0x20],
]

/** 按位表解析一组状态 */
const readBitFields = (bytes, fields) => {
  const result = {}
  for (const [key, index, supportBit, stateBit] of fields) {
    const byte = bytes[index] || 0
    result[key] = (byte & supportBit) ? ((byte & stateBit) ? '开启' : '关闭') : '不支持'
  }
  return result
}

/** 档位字母（ASCII）：P 0x50 / R 0x52 / N 0x4E / D 0x44 */
const GEAR_TEXT = { 0x50: 'p', 0x52: 'r', 0x4e: 'n', 0x44: 'd' }

const readGear = (bytes) => {
  const gear = GEAR_TEXT[bytes[2]] || ''
  return {
    shiftpValue: gear === 'p' ? '开启' : '关闭',
    shiftrValue: gear === 'r' ? '开启' : '关闭',
    shiftnValue: gear === 'n' ? '开启' : '关闭',
    shiftdValue: gear === 'd' ? '开启' : '关闭',
  }
}

/**
 * 解析车辆状态（灯光、车门、档位、充电等）
 * @param {Array<Number>} lightBytes 灯光状态字节
 * @param {Array<Number>} doorBytes 车门状态字节
 * @param {Array<Number>} otherBytes 其他状态字节
 */
const parseStatus = (lightBytes, doorBytes, otherBytes) => {
  const others = otherBytes || [0, 0, 0, 0, 0]

  const result = {
    ...readBitFields(lightBytes || [0, 0], LIGHT_FIELDS),
    ...readBitFields(doorBytes || [0, 0], DOOR_FIELDS),
    ...readBitFields(others, OTHER_FIELDS),
    ...readGear(others),
  }
  if (others.length <= 5) {
    result.chargefastValue = '不支持'
    result.chargeslowValue = '不支持'
  }
  return result
}

/* ---------------------------- 分发 ---------------------------- */

/** 帧解析表：命令标识 → 控制类型 / 日志名 / 解析函数 */
const FRAME_PARSERS = [
  { id: 0x0295, type: 4, label: '控制信息', parse: (frame, lastControlCmd) => parseControlResult(lastControlCmd, frame[frame.length - 7]) },
  { id: 0x0283, type: 1, label: 'GPS信息', parse: (frame) => parseGps(frame) },
  { id: 0x0a07, type: 2, label: '车辆状态信息', parse: (frame) => parseStatus(...parseStatusRaw(frame).slice(1)) },
  { id: 0x0299, type: 3, label: '电量里程信息', parse: (frame) => parseMileRange(frame) },
  { id: 0x029b, type: 5, label: 'VIN信息', parse: (frame) => parseVin(frame) },
  { id: 0x020b, type: 6, label: '油量信息', parse: (frame) => parseOil(frame) },
  { id: 0x099a, type: 7, label: '调试信息', parse: (frame) => parseDebug(frame) },
  { id: 0x021b, type: 8, label: '胎压信息', parse: (frame) => parseTire(frame) },
  { id: 0x022b, type: 9, label: '原车保养信息', parse: (frame) => parseCarMaint(frame) },
  { id: 0x023b, type: 10, label: '设备保养参数', parse: (frame) => parseDevMaint(frame) },
  { id: 0x024b, type: 11, label: '车型特殊数据', parse: (frame) => parseDevParam(frame) },
]

const PARSER_MAP = new Map(FRAME_PARSERS.map((item) => [item.id, item]))

/**
 * 解析一个完整帧
 * @param {Array<Number>} frame 完整帧字节
 * @param {String} lastControlCmd 最后一次发送的控制指令
 * @param {Function} callback 解析结果回调
 */
const receiveData = (frame, lastControlCmd, callback) => {
  if (!frame || frame.length <= 7) return

  const serial = [frame[4], frame[5]]
  const identifier = readShort([frame[6], frame[7]], true)

  // 通用应答 6001：只关心成功标志，无需回复
  if (identifier === 0x6001) {
    if (frame.length > 10 && readShort([frame[10]], true) === 0x00) callback(parseResult(0, serial, '', false))
    return
  }

  const parser = PARSER_MAP.get(identifier)
  if (!parser) return

  try {
    callback(parseResult(parser.type, serial, parser.parse(frame, lastControlCmd), true))
  } catch (err) {
    console.error(`解析${parser.label}失败`, err)
  }
}

/* ============================ ⑥ 控制器 ============================ */

const UUID = {
  WRITE_SERVICE_UUID        : 'FFE5',
  READ_SERVICE_UUID         : 'FFE0',
  WRITE_CHARACTERISTIC_UUID : 'FFE9',
  READ_CHARACTERISTIC_UUID  : 'FFE4',
}

const SCAN_TIMEOUT        = 15000 // 扫描超时
const CHUNK_PATTERN       = /[\s\S]{1,40}/g // 单包 40 字符
const MTU_SIZE            = 240   // 协商的 MTU
const QUICK_CLICK_GAP     = 800   // 同一操作最小间隔
const MAX_REPEAT_TIMES    = 4     // 最多重发 4 次（含首发共 5 次）
const REPEAT_INTERVAL     = 5000  // 发出后等应答的时间
const REPEAT_FAIL_DELAY   = 100   // 写入失败后重试间隔
const MIN_ANDROID_VERSION = 4.3   // 支持 BLE 的最低安卓版本

const noop = () => {}

/** 控制指令码：键名与 CONTROL_SUCCESS_TEXT 一一对应，不可改名 */
const CONTROL_CMDS = {
  CONTROL_OPEN_DOOR_POWER    : 'B510',
  CONTROL_OPEN_DOOR          : 'B500',
  CONTROL_CLOSE_DOOR         : 'B501',
  CONTROL_CLOSE_DOOR_OUTAGE  : 'BB1111', // 关锁不断电，仅 J24 临时使用
  CONTROL_REMOTE_LOOK_FOR_CAR: 'B400',
  CONTROL_CATCHCAR           : 'B100',
  CONTROL_RELEASECAR         : 'B101',
  CONTROL_OPEN_TRUNK         : 'B600',
  CONTROL_UP_WND             : 'BA00',
  CONTROL_DOWN_WND           : 'BA01',
}

/** sendType → 指令码；读取类见 READ_CMD_MAP */
const CONTROL_CMD_MAP = {
  1  : CONTROL_CMDS.CONTROL_OPEN_DOOR_POWER,
  2  : CONTROL_CMDS.CONTROL_OPEN_DOOR,
  3  : CONTROL_CMDS.CONTROL_CLOSE_DOOR,
  4  : CONTROL_CMDS.CONTROL_CLOSE_DOOR_OUTAGE,
  5  : CONTROL_CMDS.CONTROL_REMOTE_LOOK_FOR_CAR,
  10 : CONTROL_CMDS.CONTROL_RELEASECAR,
  11 : CONTROL_CMDS.CONTROL_CATCHCAR,
  15 : CONTROL_CMDS.CONTROL_OPEN_TRUNK,
  16 : CONTROL_CMDS.CONTROL_UP_WND,
  17 : CONTROL_CMDS.CONTROL_DOWN_WND,
}

/** sendType → 读取指令构建函数 */
const READ_CMD_MAP = {
  6  : gpsCmd,
  7  : stateCmd,
  8  : carInfoCmd,
  9  : replyCmd,
  12 : vinCmd,
  13 : oilCmd,
  18 : tireCmd,
  19 : carMaintCmd,
  20 : devMaintCmd,
  21 : devParamCmd,
}

/** 指令码 → 指令名，供成功文案反查 */
const CONTROL_KEY_BY_CMD = new Map(Object.entries(CONTROL_CMDS).map(([key, cmd]) => [cmd, key]))

/** 蓝牙状态（页面据此渲染提示） */
export const DEFAULT_BLUETOOTH_STATE = {
  BLUETOOTH_ERROR                  : -2,
  BLUETOOTH_CONNECT_FAILED         : -1,
  BLUETOOTH_CONNECT_SUCESS         : 0,
  BLUETOOTH_ADAPTER_UNAVAILABLE    : 1,
  BLUETOOTH_DEVICES_DISCOVERY_FAILD: 2,
  BLUETOOTH_SEND_FREQUENTLY        : 3,
  BLUETOOTH_PRE_EXECUTE            : 4,
  BLUETOOTH_NOT_FOUND              : 5,
  BLUETOOTH_UNSUPPORTED            : 6,
  BLUETOOTH_SEND_FAILED            : 7,
  BLUETOOTH_NO_RESPONSE            : 8,
}

const BLE_STATE = DEFAULT_BLUETOOTH_STATE

/** uni 回调式 API → Promise */
const call = (api, options = {}) => new Promise((resolve, reject) => api({ ...options, success: resolve, fail: reject }))

class BleController {
  constructor() {
    this.reset()
  }

  /** 复位链路状态（不清 onState / onReceive） */
  reset() {
    Object.assign(this, {
      deviceId       : '',
      connected      : false,
      connecting     : false,
      adapterOpened  : false,
      available      : false,
      discovering    : false,
      writeService   : '',
      readService    : '',
      writeChar      : '',
      readChar       : '',
      idc            : '',
      pwd            : '',
      sendType       : '',
      onState        : noop,
      onReceive      : noop,
      lastControlCmd : '',
      lastSentHex    : '',
      lastReplyHex   : '',
      scanTimer      : null,
      repeatTimer    : null,
      repeatLeft     : MAX_REPEAT_TIMES,
      listenersReady : false,
      systemType     : '',
      systemVersion  : '',
      suppressProbe  : false,
      suppressConnect: false,
      permissionInited: false,
    })
    this.recentClicks = new Map()
  }

  /* -------------------------- 对外入口 -------------------------- */

  /** 发送控车指令：节流 → 记录上下文 → 已连接直接下发，否则建链 */
  async sendData(idc, pwd, sendType, onState, onReceive) {
    if (this.isRapidRepeat('send')) return onState(BLE_STATE.BLUETOOTH_SEND_FREQUENTLY)
    onState(BLE_STATE.BLUETOOTH_PRE_EXECUTE)

    Object.assign(this, { idc, pwd, sendType, onState, onReceive })
    this.repeatLeft = MAX_REPEAT_TIMES
    this.ensureListeners()

    if (this.connected) return this.dispatch(this.buildCommand())
    if (!(await this.isSupported())) return this.emitFailure(BLE_STATE.BLUETOOTH_UNSUPPORTED)
    if (!(await this.ensureAdapter())) return this.emitFailure(BLE_STATE.BLUETOOTH_ADAPTER_UNAVAILABLE)
    // 体检或上次扫描残留会让这次 start 直接返回 already discovering，先清干净再扫
    if (this.discovering) this.stopScan()
    return this.deviceId ? this.connectAndSend() : this.scan()
  }

  /** 释放资源：清定时器 → 停扫描 → 断连接 → 关适配器 */
  releaseBle() {
    clearTimeout(this.scanTimer)
    clearTimeout(this.repeatTimer)
    this.repeatTimer = null
    if (this.discovering) this.stopScan()
    if (this.connected) this.disconnect()
    if (this.adapterOpened) this.closeAdapter()
    this.deviceId = ''
  }

  /* --------------------------- 主流程 --------------------------- */

  /** 建链并下发 */
  async connectAndSend() {
    if (this.connecting || this.connected) return
    this.connecting = true
    try {
      await call(uni.createBLEConnection, { deviceId: this.deviceId })
      this.connected = true
      log('蓝牙连接成功 ' + this.deviceId)
      await this.prepareLink()
      this.connecting = false
      this.dispatch(this.buildCommand())
    } catch (err) {
      this.connecting = false
      log('蓝牙链路建立失败', err)
      this.emitFailure(BLE_STATE.BLUETOOTH_CONNECT_FAILED)
      this.releaseBle()
    }
  }

  /** 取服务、特征值，开 notify，协商 MTU */
  async prepareLink() {
    const { services = [] } = await call(uni.getBLEDeviceServices, { deviceId: this.deviceId })
    this.writeService = this.findUuid(services, UUID.WRITE_SERVICE_UUID)
    this.readService = this.findUuid(services, UUID.READ_SERVICE_UUID)
    if (!this.writeService || !this.readService) throw new Error('未找到 FFE5/FFE0 服务')

    this.readChar = await this.fetchChar(this.readService, UUID.READ_CHARACTERISTIC_UUID)
    if (!this.readChar) throw new Error('未找到 FFE4 读特征')

    await call(uni.notifyBLECharacteristicValueChange, {
      deviceId        : this.deviceId,
      serviceId       : this.readService,
      characteristicId: this.readChar,
      state           : true,
    })
    await this.negotiateMtu()

    this.writeChar = await this.fetchChar(this.writeService, UUID.WRITE_CHARACTERISTIC_UUID)
    if (!this.writeChar) throw new Error('未找到 FFE9 写特征')
  }

  /** 从列表里挑出 uuid 含关键字的项 */
  findUuid(list = [], keyword) {
    const hit = list.find((item) => String(item.uuid || '').toUpperCase().includes(keyword))
    return hit ? hit.uuid : ''
  }

  /** 查询某个服务下的特征值 uuid */
  async fetchChar(serviceId, keyword) {
    const { characteristics = [] } = await call(uni.getBLEDeviceCharacteristics, { deviceId: this.deviceId, serviceId })
    return this.findUuid(characteristics, keyword)
  }

  /** 协商 MTU，失败不影响控车 */
  async negotiateMtu() {
    try {
      await call(uni.setBLEMTU, { deviceId: this.deviceId, mtu: MTU_SIZE })
      log('MTU 协商成功 ' + MTU_SIZE)
    } catch (err) {
      log('MTU 协商失败（忽略）', err)
    }
  }

  /* ------------------------- 环境检查 ------------------------- */

  /** 系统是否支持 BLE（版本按数值比较，"13.0" 不会被误判） */
  async isSupported() {
    if (!this.systemType) {
      await new Promise((resolve) => getSystemInfo((res) => {
        this.parseSystemInfo(res && res.system)
        resolve()
      }, resolve))
    }
    const tooOld = this.systemType.toLowerCase() === 'android' &&
      Number.parseFloat(this.systemVersion) < MIN_ANDROID_VERSION
    return !tooOld
  }

  /** 解析 "Android 13" / "iOS 16.5" */
  parseSystemInfo(system = '') {
    const matched = /^(\S+)\s+([\d.]+)/.exec(system)
    if (!matched) return
    this.systemType = matched[1]
    this.systemVersion = matched[2]
  }

  /** 确保适配器可用 */
  async ensureAdapter() {
    if (!this.adapterOpened) {
      try {
        await call(uni.openBluetoothAdapter)
        this.adapterOpened = true
      } catch (err) {
        // 重复打开是正常状态，其余视为蓝牙未开启
        if (!String(err && err.errMsg).includes('already opened')) {
          log('打开蓝牙适配器失败', err)
          return false
        }
        this.adapterOpened = true
      }
    }
    const state = await call(uni.getBluetoothAdapterState).catch((err) => err || {})
    this.available = !!state.available
    this.discovering = !!state.discovering
    return this.available
  }

  /* --------------------------- 扫描 --------------------------- */

  /** 开始扫描，超时未匹配到目标设备则提示 */
  async scan(retried = false) {
    log('开始扫描，等待设备广播')
    try {
      const { isDiscovering } = await call(uni.startBluetoothDevicesDiscovery)
      this.discovering = isDiscovering !== false
    } catch (err) {
      const msg = String(err && err.errMsg)
      if (msg.includes('already discovering')) {
        // 体检或上一次扫描残留：此时并没有在扫，直接等超时必然"未搜索到设备"，先停再重开
        if (!retried) {
          log('扫描状态残留，停止后重开')
          uni.stopBluetoothDevicesDiscovery({
            complete: () => setTimeout(() => this.scan(true), 300),
          })
          return
        }
        this.discovering = true
      } else {
        log('开始扫描失败', err)
        return this.emitFailure(BLE_STATE.BLUETOOTH_DEVICES_DISCOVERY_FAILD)
      }
    }
    clearTimeout(this.scanTimer)
    this.scanTimer = setTimeout(() => {
      if (!this.discovering) return
      log('扫描超时，未匹配到目标设备')
      this.emitFailure(BLE_STATE.BLUETOOTH_NOT_FOUND)
      this.releaseBle()
    }, SCAN_TIMEOUT)
  }

  /** 遍历本次找到的全部设备，匹配到目标后连接 */
  handleDeviceFound({ devices = [] } = {}) {
    // 权限体检自己也在扫描，此期间不发起连接
    if (this.suppressConnect) return log(`体检中，忽略 ${devices.length} 个设备广播`)
    if (this.connected || this.connecting) return
    const target = devices.find((device) => this.isTarget(device))
    if (!target) return
    log('匹配到目标设备：' + (target.name || target.localName || target.deviceId))
    this.deviceId = target.deviceId
    clearTimeout(this.scanTimer)
    this.stopScan()
    if (this.isRapidRepeat('found')) return
    this.connectAndSend()
  }

  /** 名称或广播数据里包含 idc 即视为目标车 */
  isTarget(device) {
    if (!this.idc) return false
    if (device.name === this.idc || device.localName === this.idc) return true
    return !!device.advertisData && bufferToString(device.advertisData).includes(this.idc)
  }

  stopScan() {
    this.discovering = false
    uni.stopBluetoothDevicesDiscovery({ fail: (err) => log('停止扫描失败', err) })
  }

  disconnect() {
    this.connected = false
    uni.closeBLEConnection({ deviceId: this.deviceId, fail: (err) => log('断开连接失败', err) })
  }

  closeAdapter() {
    this.adapterOpened = false
    this.available = false
    // 程序自己关的适配器不算用户切换蓝牙，1.5 秒内不弹体检窗
    this.suppressProbe = true
    setTimeout(() => { this.suppressProbe = false }, 1500)
    uni.closeBluetoothAdapter({ fail: (err) => log('关闭适配器失败', err) })
  }

  /* --------------------------- 监听 --------------------------- */

  /** 系统蓝牙开关翻转时自动做一次权限体检并弹窗 */
  handleAdapterChange(res = {}) {
    const opened = !!res.available
    const changed = this.available !== opened
    this.available = opened
    this.discovering = !!res.discovering
    if (!changed || this.suppressProbe) return
    // 网络模式不看蓝牙开关，省掉无意义的探测
    if (!isBluetoothMode()) return
    this.checkPermissions()
  }

  /** 手动触发体检：先停自己的扫描，避免和探测扫描打架 */
  async checkPermissions(options = {}) {
    if (this.discovering) this.stopScan()
    return checkPermissions(this, options)
  }

  /**
   * 启动初始化：打开适配器 + 注册监听，之后用户切换蓝牙能即时弹体检窗
   * @param {Boolean} announce 为 true 时冷启动直接弹出完整体检结论（调试期想看结果就传 true）
   *
   * 首次：静默体检一次，存在失败项才弹；announce 为 true 则必定弹
   * 之后：蓝牙可用状态发生变化（用户改了开关）直接弹窗说明原因
   */
  async initBluetooth({ announce = false } = {}) {
    const before = this.available
    const first = !this.permissionInited
    this.permissionInited = true

    // 监听先挂上：用户之后自己切到蓝牙模式，开关变化才能即时响应
    this.ensureListeners()

    // 网络模式：不开适配器、不做体检，等真要用蓝牙再说
    if (!isBluetoothMode()) return

    const opened = await this.ensureAdapter().catch(() => false)

    if (!opened || (!first && before !== this.available)) return this.checkPermissions()
    if (!first) return

    const report = await checkPermissions(this, { quiet: !announce })
    if (!announce && report.failed.length) showPermissionReport(report, () => this.checkPermissions())
  }

  /** 全局事件只注册一次 */
  ensureListeners() {
    if (this.listenersReady) return
    this.listenersReady = true
    uni.onBluetoothDeviceFound((res) => this.handleDeviceFound(res))
    uni.onBLEConnectionStateChange(({ connected }) => {
      this.connected = connected
      this.emitState(connected ? BLE_STATE.BLUETOOTH_CONNECT_SUCESS : BLE_STATE.BLUETOOTH_ERROR)
    })
    uni.onBluetoothAdapterStateChange((res) => {
      log('适配器状态变化', res)
      this.handleAdapterChange(res)
    })
    uni.onBLECharacteristicValueChange((res) => this.handleValueChange(res))
  }

  /** 处理设备回传的字节 */
  handleValueChange({ value } = {}) {
    const hex = value ? bufferToHex(value) : ''
    if (!hex) return

    let frame = filterOnePage(hexToBytes(hex))
    while (frame) {
      const frameHex = bufferToHex(frame)
      // 回复 6001 太慢会触发设备重发，重复帧直接丢弃
      if (frameHex === this.lastReplyHex) return log('收到重复帧，忽略')
      this.lastReplyHex = frameHex
      this.handleFrame(frame)
      frame = filterOnePage(null)
    }
  }

  /** 解析单个完整包 */
  handleFrame(frame) {
    receiveData(frame, this.lastControlCmd, (data) => {
      if (data.reply && (lastSerial = data.serilalOBDNum)) {
        log('回复 6001 通用应答')
        this.dispatch(replyCmd(data.serilalOBDNum), true)
      }
      if (data.controlType === 0) return this.clearRepeat()
      this.onReceive(data)
    })
  }

  /* --------------------------- 指令 --------------------------- */

  /** 按 sendType 构建指令 */
  buildCommand() {
    const controlCode = CONTROL_CMD_MAP[this.sendType]
    if (!controlCode) {
      const reader = READ_CMD_MAP[this.sendType]
      return reader ? reader() : ''
    }
    this.lastControlCmd = controlCode
    return controlCmd(controlCode, this.pwd)
  }

  /** 分包串行下发；once 为 true 时只发一次（6001 应答） */
  async dispatch(hex, once = false) {
    if (!this.connected) {
      log('未连接，指令未发送')
      return this.emitFailure(BLE_STATE.BLUETOOTH_SEND_FAILED)
    }
    if (!hex) return

    this.lastSentHex = hex
    try {
      for (const chunk of hex.match(CHUNK_PATTERN) || []) {
        await call(uni.writeBLECharacteristicValue, {
          deviceId        : this.deviceId,
          serviceId       : this.writeService,
          characteristicId: this.writeChar,
          value           : hexToBuffer(chunk).buffer,
        })
      }
    } catch (err) {
      log('指令写入失败', err)
      return this.scheduleRepeat(false)
    }

    log('指令发送成功 ' + Date.now())
    if (once) return this.releaseBle()
    this.scheduleRepeat(true)
  }

  /** 安排一次重发；次数用尽后回传最终状态 */
  scheduleRepeat(written) {
    clearTimeout(this.repeatTimer)
    this.repeatTimer = setTimeout(() => {
      if (this.repeatLeft > 0) {
        this.repeatLeft -= 1
        log(`第 ${MAX_REPEAT_TIMES - this.repeatLeft} 次重发：` + this.lastSentHex)
        return this.dispatch(this.lastSentHex)
      }
      this.repeatLeft = MAX_REPEAT_TIMES
      this.emitFailure(written ? BLE_STATE.BLUETOOTH_NO_RESPONSE : BLE_STATE.BLUETOOTH_SEND_FAILED)
    }, written ? REPEAT_INTERVAL : REPEAT_FAIL_DELAY)
  }

  /** 收到应答，取消重发 */
  clearRepeat() {
    if (!this.repeatTimer) return
    clearTimeout(this.repeatTimer)
    this.repeatTimer = null
    this.repeatLeft = MAX_REPEAT_TIMES
    log('收到应答，取消重发')
  }

  /* ------------------------- 内部工具 ------------------------- */

  /** 状态回传 */
  emitState(state) {
    this.onState(state)
  }

  /** 先关弹窗再报具体失败，保持页面提示顺序 */
  emitFailure(code) {
    this.emitState(BLE_STATE.BLUETOOTH_ERROR)
    if (code) this.emitState(code)
  }

  /** 同一操作在 800ms 内重复触发则忽略（按动作名各存时间） */
  isRapidRepeat(name) {
    const now = Date.now()
    const last = this.recentClicks.get(name) || 0
    this.recentClicks.set(name, now)
    const rapid = now - last < QUICK_CLICK_GAP
    if (rapid) log('禁止重复操作：' + name)
    return rapid
  }
}

/* ========================= ⑦ 权限体检 ========================= */

/**
 * 判定原则：不看"有没有点过允许"，只认实测结果
 *   蓝牙开关   → 能打开适配器且 available 为真
 *   定位       → 真的回调出经纬度
 *   附近设备   → 真的扫到了设备（App 端另查系统权限位，避免"周围没设备"误判）
 */

const PROBE_SCAN_MS = 4000
/** 等 GPS 坐标的上限：超时按"待确认"，不阻塞体检结论 */
const PROBE_LOCATION_TIMEOUT_MS = 5000

/** 等待页面注册报告视图的时间，超时退回系统弹窗 */
const REPORT_VIEWER_WAIT_MS = 1500

/**
 * 当前控车模式：网络模式完全不依赖蓝牙，权限体检一律静默
 * 只有用户真的切到蓝牙模式，才需要提示蓝牙/定位/附近设备权限
 */
const CONTROL_MODE = { NETWORK: -4, BLUETOOTH: -5 }
let controlMode = CONTROL_MODE.NETWORK
const setControlMode = (mode) => {
  controlMode = mode === CONTROL_MODE.BLUETOOTH ? CONTROL_MODE.BLUETOOTH : CONTROL_MODE.NETWORK
  log('控车模式：' + (controlMode === CONTROL_MODE.BLUETOOTH ? '蓝牙' : '网络'))
}
const isBluetoothMode = () => controlMode === CONTROL_MODE.BLUETOOTH

const PROBE_ICON = { pass: '✅', fail: '❌', unknown: '⚠️' }

/**
 * @param {String} fix 修复入口：setting 可在应用内跳设置页解决；system 必须去手机系统设置/开关手动处理
 */
const probeItem = (key, name, state, detail, fix = null) => ({ key, name, state, detail, fix })

/** 当前系统信息（App 与小程序字段一致的部分） */
const probeSystemInfo = () => new Promise((resolve) => getSystemInfo((res) => resolve(res || {}), resolve))

/** 当前平台（ios / android / 其他），文案按平台区分全靠它 */
const currentPlatform = () => {
  try {
    return String((uni.getSystemInfoSync() || {}).platform || '')
  } catch (err) {
    return ''
  }
}

/** 蓝牙开关没打开时的开启指引 */
const bluetoothOffTip = () => (/ios|iphone|ipad/i.test(currentPlatform())
  ? '开启：控制中心点蓝牙图标，或 设置 → 蓝牙 → 打开。'
  : '开启：下拉状态栏点蓝牙图标，或 设置 → 蓝牙 → 打开。')

/** 蓝牙开关：适配器能打开且 available 为真 */
const probeBluetooth = async () => {
  try {
    await call(uni.openBluetoothAdapter)
  } catch (err) {
    const msg = String((err && err.errMsg) || err || '')
    // 原始报错只进日志
    log('打开蓝牙适配器失败：' + msg)
    if (/permission|10009/i.test(msg)) return probeItem('bluetooth', '蓝牙开关', 'fail', '没有蓝牙权限。' + bleFixTip(), 'system')
    if (/10001|not available|not opened/i.test(msg)) return probeItem('bluetooth', '蓝牙开关', 'fail', '手机蓝牙没打开。' + bluetoothOffTip(), 'system')
    return probeItem('bluetooth', '蓝牙开关', 'unknown', '蓝牙没能启动，请重试。')
  }
  const state = await call(uni.getBluetoothAdapterState).catch((err) => err || {})
  if (state && state.available) return probeItem('bluetooth', '蓝牙开关', 'pass', '适配器已打开，可以正常使用')
  return probeItem('bluetooth', '蓝牙开关', 'fail', '手机蓝牙没打开。' + bluetoothOffTip(), 'system')
}

/** 定位失败原因归类（不同端文案差异很大，按关键字判） */
const classifyLocationError = (err) => {
  const msg = String((err && err.errMsg) || err || '')
  if (/system permission|permission denied/i.test(msg)) return probeItem('location', '定位权限', 'fail', '系统未授予本应用定位权限，请到手机设置-应用-权限里开启', 'system')
  if (/auth deny|auth denied|authorize/i.test(msg)) return probeItem('location', '定位权限', 'fail', '本应用的定位授权被拒绝，请允许后重试', 'setting')
  if (/location ?service|LOCATIONSWITCH|定位服务|switch.*location/i.test(msg)) return probeItem('location', '定位权限', 'fail', '手机的系统定位开关没打开，请下拉状态栏打开"位置信息"', 'system')
  return probeItem('location', '定位权限', 'unknown', '定位失败：' + msg)
}

/**
 * 定位授权是否已被用户拒绝过
 * 微信规则：拒绝过的 scope 再调 authorize 不会弹框、直接 fail，只能进设置页手动打开，
 * 所以这里要记住状态，点"去开启权限"时据此决定走哪条路
 */
let locationAuthDenied = false

/** 定位：必须真的回调出经纬度才算拿到 */
const probeLocation = async (info = {}) => {
  if (info.locationEnabled === false) return probeItem('location', '定位权限', 'fail', '手机的系统定位开关没打开，请下拉状态栏打开"位置信息"', 'system')

  const setting = await call(uni.getSetting).catch(() => ({}))
  const scope = setting && setting.authSetting ? setting.authSetting['scope.userLocation'] : undefined
  locationAuthDenied = scope === false
  if (locationAuthDenied) return probeItem('location', '定位权限', 'fail', '本应用的定位授权被拒绝，请允许后重试', 'setting')

  const state = await Promise.race([
    new Promise((resolve) => {
      uni.getLocation({
        type    : 'gcj02',
        success : (res) => resolve(res && res.latitude ? 'pass' : 'unknown'),
        fail    : (err) => resolve(classifyLocationError(err)),
      })
    }),
    // 取不到坐标时别一直挂着，超时按"待确认"处理，弹窗才不会卡住
    new Promise((resolve) => setTimeout(() => resolve('timeout'), PROBE_LOCATION_TIMEOUT_MS)),
  ])
  if (typeof state === 'object') return state
  if (state === 'timeout') return probeItem('location', '定位权限', 'unknown', `定位 ${PROBE_LOCATION_TIMEOUT_MS / 1000} 秒内没返回坐标，请确认定位开关后重试`)
  return state === 'pass'
    ? probeItem('location', '定位权限', 'pass', '已成功取到坐标，定位可用')
    : probeItem('location', '定位权限', 'unknown', '定位没有返回坐标，请重试')
}

/**
 * 快速版定位判定：只看授权和开关状态，不等 GPS 坐标
 * 切模式这类场景用它，避免为了一个坐标把界面卡住好几秒
 */
const probeLocationQuick = async (info = {}) => {
  if (info.locationEnabled === false) return probeItem('location', '定位权限', 'fail', '手机的系统定位开关没打开，请下拉状态栏打开"位置信息"', 'system')

  const setting = await call(uni.getSetting).catch(() => ({}))
  const scope = setting && setting.authSetting ? setting.authSetting['scope.userLocation'] : undefined
  locationAuthDenied = scope === false
  if (locationAuthDenied) return probeItem('location', '定位权限', 'fail', '本应用的定位授权被拒绝，请允许后重试', 'setting')

  // #ifdef APP-PLUS
  const facts = probeNativeFacts()
  if (facts) {
    if (facts.location === false) return probeItem('location', '定位权限', 'fail', '系统未授予本应用定位权限，请到手机设置-应用-权限里开启', 'system')
    if (facts.location === true) return probeItem('location', '定位权限', 'pass', '系统已授予本应用定位权限')
  }
  // #endif

  if (scope === true) return probeItem('location', '定位权限', 'pass', '定位授权已开启')
  return probeItem('location', '定位权限', 'unknown', '点"重新检测"实测一次，确认能取到坐标')
}

/**
 * 蓝牙类权限的开启指引（按系统给对应路径）
 * 安卓 12 起扫描/连接叫「附近的设备/邻近设备」，11 及以下没有这一项，靠「位置信息」+ 蓝牙开关；
 * iOS 只有系统级「蓝牙」授权，没有"附近设备"这一层
 */
const bleFixTip = () => (/ios|iphone|ipad/i.test(currentPlatform())
  ? '开启：设置 → 本应用 → 蓝牙 → 打开。'
  : '开启：设置 → 应用 → 本应用 → 权限 → 附近的设备 → 允许（11 及以下改开位置信息+蓝牙）。')

/**
 * 附近设备：真的扫到设备才算权限可用
 *
 * 这里刻意不碰 onBluetoothDeviceFound / offBluetoothDeviceFound：
 * 微信的 offBluetoothDeviceFound 不接受回调参数，一调就是把所有监听全摘掉，
 * 会把控车用的 handleDeviceFound 一并删掉，导致之后"开锁"永远收不到设备 → 未搜索到蓝牙设备。
 * 所以改用 getBluetoothDevices 取扫描结果做快照比对。
 */
const probeNearby = async (owner) => {
  const snapshot = async () => {
    const res = await call(uni.getBluetoothDevices).catch(() => ({ devices: [] }))
    const ids = ((res && res.devices) || []).map((device) => device.deviceId).filter(Boolean)
    return new Set(ids)
  }

  const before = await snapshot()
  let startedByUs = true

  try {
    await call(uni.startBluetoothDevicesDiscovery, { allowDuplicatesKey: false })
  } catch (err) {
    const msg = String((err && err.errMsg) || err || '')
    if (/already discovering/i.test(msg)) {
      // 控车自己正在扫描，别停它
      startedByUs = false
    } else if (/permission|10009/i.test(msg)) {
      return probeItem('nearby', '附近设备权限', 'fail', '没有"附近的设备"权限。' + bleFixTip(), 'system')
    } else {
      // 原始报错只进日志，弹窗上不展示英文
      log('探测扫描没能启动：' + msg)
      return probeItem('nearby', '附近设备权限', 'unknown', '扫描没能启动。' + bleFixTip())
    }
  }

  await new Promise((resolve) => setTimeout(resolve, PROBE_SCAN_MS))
  const after = await snapshot()
  if (startedByUs) {
    uni.stopBluetoothDevicesDiscovery({})
    // 探测扫描是这里起的，停掉后要把控制器的扫描标记复位，否则控车会误以为还在扫
    if (owner) owner.discovering = false
  }

  const fresh = [...after].filter((deviceId) => !before.has(deviceId))
  if (fresh.length) return probeItem('nearby', '附近设备权限', 'pass', `扫描已生效，${PROBE_SCAN_MS / 1000} 秒内新发现 ${fresh.length} 个设备`)
  if (after.size) return probeItem('nearby', '附近设备权限', 'pass', `扫描已生效，当前可识别 ${after.size} 个设备`)
  return probeItem('nearby', '附近设备权限', 'unknown', `4 秒内没扫到设备（周围可能没有蓝牙设备）。` + bleFixTip())
}

/**
 * 快速版附近设备判定：只读系统权限位，不做 4 秒扫描
 * 小程序端读不到权限位，返回"待确认"，让用户手动点重测再实测
 */
const probeNearbyQuick = () => {
  // #ifdef APP-PLUS
  const facts = probeNativeFacts()
  if (facts) {
    if (facts.scan === false || facts.connect === false) {
      return probeItem('nearby', '附近设备权限', 'fail', '没有"附近的设备"权限。' + bleFixTip(), 'system')
    }
    if (facts.scan === true) return probeItem('nearby', '附近设备权限', 'pass', '系统权限位已确认授予')
  }
  // #endif
  return probeItem('nearby', '附近设备权限', 'unknown', '点"重新检测"实测一次。' + bleFixTip())
}

// #ifdef APP-PLUS
/** 安卓原生权限位（失败返回 null，不影响主结论） */
const probeNativeFacts = () => {
  try {
    const main = plus.android.runtimeMainActivity()
    const PackageManager = plus.android.importClass('android.content.pm.PackageManager')
    const granted = (name) => main.checkSelfPermission(name) === PackageManager.PERMISSION_GRANTED
    const sdkInt = Number(plus.android.importClass('android.os.Build$VERSION').SDK_INT)
    const facts = { sdkInt, location: granted('android.permission.ACCESS_FINE_LOCATION') }

    if (sdkInt >= 31) {
      facts.scan = granted('android.permission.BLUETOOTH_SCAN')
      facts.connect = granted('android.permission.BLUETOOTH_CONNECT')
    }
    try {
      const Context = plus.android.importClass('android.content.Context')
      const manager = main.getSystemService(Context.LOCATION_SERVICE)
      plus.android.importClass(manager)
      facts.locationEnabled = manager.isLocationEnabled()
    } catch (err) {
      facts.locationEnabled = null
    }
    try {
      const BluetoothAdapter = plus.android.importClass('android.bluetooth.BluetoothAdapter')
      const adapter = BluetoothAdapter.getDefaultAdapter()
      facts.bluetoothEnabled = adapter ? adapter.isEnabled() : null
    } catch (err) {
      facts.bluetoothEnabled = null
    }
    return facts
  } catch (err) {
    return null
  }
}

/** 用原生事实纠正/补强结论 */
const applyNativeFacts = (items, facts) => {
  const pick = (key) => items.find((it) => it.key === key)
  const bluetooth = pick('bluetooth')
  const location = pick('location')
  const nearby = pick('nearby')

  if (facts.bluetoothEnabled === false) Object.assign(bluetooth, { state: 'fail', detail: '系统蓝牙开关处于关闭状态', fix: 'system' })
  if (facts.locationEnabled === false) Object.assign(location, { state: 'fail', detail: '手机的系统定位开关没打开，请下拉状态栏打开"位置信息"', fix: 'system' })
  if (facts.location === false) Object.assign(location, { state: 'fail', detail: '系统未授予本应用定位权限，请到手机设置-应用-权限里开启', fix: 'system' })

  if (facts.scan === false || facts.connect === false) {
    Object.assign(nearby, { state: 'fail', detail: '没有"附近的设备"权限。' + bleFixTip(), fix: 'system' })
  } else if (facts.scan === true && nearby.state === 'unknown') {
    Object.assign(nearby, { state: 'pass', detail: '系统权限位已确认授予（这次没扫到设备，可能周围没有设备）', fix: null })
  }
  return items
}
// #endif

// #ifdef APP-PLUS
/** App 端直达对应系统页面：蓝牙开关、定位开关、本应用权限页 */
const openAndroidSettings = (target) => {
  try {
    const main = plus.android.runtimeMainActivity()
    const Intent = plus.android.importClass('android.content.Intent')
    let intent

    if (target === 'bluetooth') {
      intent = new Intent('android.settings.BLUETOOTH_SETTINGS')
    } else if (target === 'location') {
      intent = new Intent('android.settings.LOCATION_SOURCE_SETTINGS')
    } else {
      const Uri = plus.android.importClass('android.net.Uri')
      intent = new Intent('android.settings.APPLICATION_DETAILS_SETTINGS', Uri.parse('package:' + main.getPackageName()))
    }
    main.startActivity(intent)
    return true
  } catch (err) {
    log('打开系统设置页失败：' + ((err && err.message) || err))
    return false
  }
}
// #endif

/** 小程序设置页（含当前位置授权开关） */
const openSettingPage = (resolve) => {
  if (typeof uni.openSetting !== 'function') return resolve('failed')
  uni.openSetting({
    success: () => resolve('auto'),
    fail   : () => resolve('failed'),
  })
}

/**
 * 尽量把用户送到"能真正打开权限的那个页面"
 * 铁律：微信要求 openSetting / authorize 必须在用户点击的同步调用栈里触发，
 * 一旦先 await 过别的东西再调，就会被判成非手势调用而静默失败——所以这里不做任何前置异步
 * @param {String} target bluetooth | location | app
 * @returns {Promise<String>} auto 授权框/设置页关闭即回可自动重测；manual 去系统页需手动重测；
 *                            denied 已拒绝过且进不了设置页，需引导用户走右上角菜单；failed 打不开
 */
const openPermissionSetting = (target = 'app') => new Promise((resolve) => {
  // #ifdef APP-PLUS
  if (openAndroidSettings(target)) return resolve('manual')
  if (typeof uni.openAppAuthorizeSetting === 'function') {
    uni.openAppAuthorizeSetting({
      success: () => resolve('manual'),
      fail   : () => resolve('failed'),
    })
    return
  }
  // #endif

  // 小程序端：定位是唯一有系统授权框的项
  if (target === 'location' && typeof uni.authorize === 'function') {
    if (!locationAuthDenied) {
      uni.authorize({
        scope  : 'scope.userLocation',
        success: () => resolve('auto'),
        fail   : () => resolve('denied'),
      })
      return
    }
    // 已拒绝过：authorize 不会再弹框，直接从点击栈里开小程序设置页
    openSettingPage(resolve)
    return
  }
  openSettingPage(resolve)
})

/** 报告展示交给页面上的 <ble-permission-modal> 渲染；它没挂载时先缓存，超时再退回系统弹窗 */
let reportViewer = null
let pendingReport = null

const showModalReport = (report, onRetry) => {
  const lines = report.items.map((it) => `${PROBE_ICON[it.state]} ${it.name}：${it.detail}`)
  const summary = report.failed.length
    ? `有 ${report.failed.length} 项没有真正拿到`
    : report.unknown.length ? '没有明确失败项，但有项目需要现场确认' : '权限都已确认可用'

  uni.showModal({
    title      : '蓝牙权限体检',
    content    : `${summary}\n\n${lines.join('\n')}`,
    confirmText: '知道了',
    cancelText : '重测',
    success    : ({ cancel }) => { if (cancel && onRetry) onRetry() },
  })
}

/** 页面注册/注销报告视图；注册时若有待展示报告立即补发 */
const setReportViewer = (viewer) => {
  reportViewer = typeof viewer === 'function' ? viewer : null
  if (!reportViewer || !pendingReport) return
  const report = pendingReport
  pendingReport = null
  reportViewer(report)
}

/** 弹窗展示体检结论；点"重测"重新跑一遍完整探测 */
const showPermissionReport = (report, onRetry) => {
  // 网络控车用不到蓝牙，没有理由为蓝牙权限打扰用户
  if (!isBluetoothMode()) return log('网络模式，跳过权限体检弹窗')
  if (reportViewer) return reportViewer(report, onRetry)

  pendingReport = report
  // 页面还没挂载时等它接住；超时仍没人接就退回系统弹窗，保证提示不丢
  setTimeout(() => {
    if (pendingReport !== report || reportViewer) return
    pendingReport = null
    showModalReport(report, onRetry)
  }, REPORT_VIEWER_WAIT_MS)
}


/**
 * 执行一次完整体检
 * @param {Object} owner 控制器实例（用于停掉自身扫描、重测时回传）
 * @param {Object} options quiet 为 true 时不弹窗，只返回报告
 *                       fast 为 true 时走快速判定（不取坐标、不扫描），用于切模式这类需要即时出结论的场景
 */
const checkPermissions = async (owner, { quiet = false, fast = false } = {}) => {
  const info = await probeSystemInfo()
  // iOS 没有"附近的设备"这层权限（那是 Android 12 才拆出的 BLUETOOTH_SCAN/CONNECT），
  // 既不用探测也不用在弹窗里列出来
  const isIOS = /ios|iphone|ipad/i.test(String(info.platform || ''))
  const items = []

  if (owner) owner.suppressConnect = true
  try {
    items.push(await probeBluetooth())
    items.push(fast ? await probeLocationQuick(info) : await probeLocation(info))
    if (!isIOS) items.push(fast ? probeNearbyQuick() : await probeNearby(owner))
  } finally {
    if (owner) owner.suppressConnect = false
  }

  // #ifdef APP-PLUS
  const facts = probeNativeFacts()
  if (facts) applyNativeFacts(items, facts)
  // #endif

  // App 端（安卓/苹果）都能直达系统设置，失败项可以给"去开启"；小程序端只有应用内授权项可跳
  const canJumpSystem = typeof plus !== 'undefined' && (!!plus.android || !!plus.ios)

  const firstFail = items.find((it) => it.state === 'fail')
  const report = {
    items,
    passed    : items.filter((it) => it.state === 'pass'),
    failed    : items.filter((it) => it.state === 'fail'),
    unknown   : items.filter((it) => it.state === 'unknown'),
    /** 失败项里有能在应用内跳设置页解决的，弹窗才给"去设置"按钮 */
    canOpenSet: canJumpSystem || items.some((it) => it.state === 'fail' && it.fix === 'setting'),
    /** 失败项里有属于手机系统级开关/权限的 */
    hasSystem : items.some((it) => it.state === 'fail' && it.fix === 'system'),
    /** 跳转目标：蓝牙开关页 / 定位开关页 / 应用权限页 */
    jumpTarget: firstFail ? ({ bluetooth: 'bluetooth', location: 'location' }[firstFail.key] || 'app') : null,
    platform  : info.platform || '',
    system    : info.system || '',
    isIOS,
  }
  log('权限体检：' + items.map((it) => `${it.name}=${it.state}`).join(' '))
  if (!quiet) showPermissionReport(report, () => checkPermissions(owner))
  return report
}

/* ============================= 导出 ============================= */

const controller = new BleController()

export default {
  sendData  : (...args) => controller.sendData(...args),
  releaseBle: () => controller.releaseBle(),
  /** 启动时调用一次：只注册蓝牙开关监听；网络模式下不开适配器也不体检，切到蓝牙模式才启用 */
  initBluetooth: (options) => controller.initBluetooth(options),
  /** 手动体检：bleManager.checkPermissions() 直接弹窗；传 { quiet: true } 只取报告 */
  checkPermissions: (options) => controller.checkPermissions(options),
  /** 页面弹窗组件注册处：注册后体检结论由组件渲染，不再走系统弹窗 */
  setReportViewer,
  /** 只弹已拿到的体检结论（网络模式下会被忽略） */
  showPermissionReport,
  /** 页面切换控车模式时同步进来：网络模式不弹权限窗，蓝牙模式才弹 */
  setControlMode,
  CONTROL_MODE,
  /** 打开权限设置页：解决"定位授权被拒绝"这类可在应用内改的项 */
  openPermissionSetting,
  DEFAULT_BLUETOOTH_STATE,
}

import './style.css'
import ePub from 'epubjs'
import { db } from './db.js'

// Размер одной «позиции» в символах: меньше значение, точнее ползунок
const LOCATION_SIZE = 150

let book = null
let bookRec = null // запись открытой книги из базы
let rendition = null
let dragging = false
let session = 0 // меняется при открытии/закрытии книги, чтобы отбрасывать устаревшие операции
let current = null // выбранное слово/фраза, которое сейчас в окне перевода
let currentTab = 'learning' // 'learning' (Учу) или 'learned' (Выучено)
let saveTimer = null
let coverUrls = []
let toastTimer = null

const libraryEl = document.getElementById('library')
const readerEl = document.getElementById('reader')
const booksGrid = document.getElementById('books-grid')
const readerTitle = document.getElementById('reader-title')
const progressEl = document.getElementById('progress')
const popup = document.getElementById('popup')
const popupText = document.getElementById('popup-text')
const saveBtn = document.getElementById('save-btn')
const slider = document.getElementById('slider')

// Просим браузер не удалять данные приложения при нехватке места
if (navigator.storage && navigator.storage.persist) {
  navigator.storage.persist()
}

// ---------- Тема оформления ----------
let theme = 'dark'
try {
  theme = localStorage.getItem('theme') || 'dark'
} catch (err) {
  // хранилище недоступно, остаётся тёмная
}

function registerReaderThemes() {
  const textTags =
    'p, span, div, li, blockquote, h1, h2, h3, h4, h5, h6, i, em, b, strong, td, th, font, small'

  rendition.themes.register('dark', {
    'html, body': { background: '#181818 !important', color: '#c4c4c4 !important' },
    [textTags]: { color: '#c4c4c4 !important' },
    'a, a *': { color: '#8ab4f8 !important' },
    '::selection': { background: 'rgba(110, 168, 254, 0.35)' },
  })

  rendition.themes.register('light', {
    'html, body': { background: '#ffffff !important', color: '#222222 !important' },
    [textTags]: { color: '#222222 !important' },
    'a, a *': { color: '#1a5fb4 !important' },
  })

  rendition.themes.select(theme)
}

function applyTheme() {
  document.documentElement.dataset.theme = theme
  document.querySelectorAll('.theme-toggle').forEach((b) => {
    b.textContent = theme === 'dark' ? '☀️' : '🌙'
  })
  if (rendition) rendition.themes.select(theme)
}

document.querySelectorAll('.theme-toggle').forEach((btn) => {
  btn.addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark'
    try {
      localStorage.setItem('theme', theme)
    } catch (err) {
      // не страшно, тема просто не запомнится
    }
    applyTheme()
  })
})

// ---------- Плашка внизу (уведомления и «Отменить») ----------
function closeToast() {
  clearInterval(toastTimer)
  const old = document.getElementById('undo-toast')
  if (old) old.remove()
}

function showToast(message, actionLabel, onAction) {
  closeToast()

  const toast = document.createElement('div')
  toast.id = 'undo-toast'

  const label = document.createElement('span')
  label.textContent = message
  toast.append(label)

  let left = actionLabel ? 6 : 4
  let actionBtn = null

  if (actionLabel) {
    actionBtn = document.createElement('button')
    actionBtn.textContent = `${actionLabel} (${left})`
    actionBtn.addEventListener('click', async () => {
      closeToast()
      await onAction()
    })
    toast.append(actionBtn)
  }

  const close = document.createElement('button')
  close.className = 'toast-close'
  close.textContent = '×'
  close.title = 'Закрыть'
  close.addEventListener('click', closeToast)
  toast.append(close)

  document.body.appendChild(toast)

  toastTimer = setInterval(() => {
    left -= 1
    if (left <= 0) {
      closeToast()
    } else if (actionBtn) {
      actionBtn.textContent = `${actionLabel} (${left})`
    }
  }, 1000)
}

// ---------- Прогресс и ползунок ----------
function updateProgress(location) {
  if (!book || !book.locations || !book.locations.total) return
  const cfi = location.start.cfi
  const pos = Math.max(0, book.locations.locationFromCfi(cfi))
  const percent = (book.locations.percentageFromCfi(cfi) * 100).toFixed(1)
  if (!dragging) {
    slider.value = pos
    progressEl.textContent = `${percent}% · позиция ${pos + 1} из ${book.locations.total}`
  }
}

slider.addEventListener('input', () => {
  if (!book || !book.locations || !book.locations.total) return
  dragging = true
  const total = book.locations.total
  const percent = ((slider.value / total) * 100).toFixed(1)
  progressEl.textContent = `Перейти: ${percent}% · позиция ${Number(slider.value) + 1} из ${total}`
})

slider.addEventListener('change', () => {
  dragging = false
  if (!book || !book.locations || !book.locations.total) return
  const cfi = book.locations.cfiFromLocation(Number(slider.value))
  if (!cfi) return
  hidePopup()
  rendition.display(cfi)
})

// ---------- Сохранение позиции чтения ----------
async function saveNow(location) {
  if (!bookRec || !book) return
  const cfi = location.start.cfi
  const changes = { cfi }
  if (book.locations && book.locations.total) {
    changes.percent = book.locations.percentageFromCfi(cfi) * 100
  }
  await db.books.update(bookRec.id, changes)
}

function onRelocated(location) {
  updateProgress(location)
  clearTimeout(saveTimer)
  saveTimer = setTimeout(() => saveNow(location), 400)
}

// ---------- Перевод ----------
async function translateChunk(text) {
  const hasRussian = /[а-яё]/i.test(text)
  const pair = hasRussian ? 'ru|en' : 'en|ru'
  const url =
    'https://api.mymemory.translated.net/get?q=' +
    encodeURIComponent(text) +
    '&langpair=' + pair
  const res = await fetch(url)
  const data = await res.json()
  return data.responseData.translatedText
}

function splitText(text, maxLen = 300) {
  const sentences = text.match(/[^.!?…]+[.!?…]*\s*/g) || [text]
  const chunks = []
  let currentChunk = ''

  for (const sentence of sentences) {
    if ((currentChunk + sentence).length <= maxLen) {
      currentChunk += sentence
      continue
    }
    if (currentChunk) chunks.push(currentChunk)
    currentChunk = ''

    // очень длинное предложение режем по словам
    if (sentence.length > maxLen) {
      let part = ''
      for (const word of sentence.split(' ')) {
        if ((part + ' ' + word).length > maxLen) {
          chunks.push(part)
          part = word
        } else {
          part += (part ? ' ' : '') + word
        }
      }
      currentChunk = part
    } else {
      currentChunk = sentence
    }
  }
  if (currentChunk) chunks.push(currentChunk)
  return chunks
}

async function translate(text) {
  const parts = []
  for (const chunk of splitText(text)) {
    parts.push(await translateChunk(chunk))
  }
  return parts.join(' ')
}

// ---------- Окно перевода ----------
function hidePopup() {
  popup.hidden = true
  current = null
}

function getContext(node, text) {
  if (text.length > 200) return ''
  if (node && node.nodeType === 3) node = node.parentElement
  const block =
    node && node.closest
      ? node.closest('p, div, li, blockquote, h1, h2, h3, h4, h5, h6')
      : null
  if (!block) return ''
  const full = block.textContent.replace(/\s+/g, ' ').trim()
  const sentences = full.match(/[^.!?…]+[.!?…]*["»”)]*\s*/g) || [full]
  const found = sentences.find((s) => s.includes(text))
  return found ? found.trim().slice(0, 500) : ''
}

async function showTranslation(text, context, rect, frameRect) {
  const item = { text, context, translation: '' }
  current = item

  popupText.textContent = '...'
  saveBtn.hidden = true
  saveBtn.disabled = false
  saveBtn.textContent = 'Сохранить'
  popup.hidden = false

  let x = frameRect.left + rect.left
  let y = frameRect.top + rect.top - 8
  x = Math.max(8, Math.min(x, window.innerWidth - 308))

  if (y < 70) {
    // сверху нет места, показываем под словом
    y = frameRect.top + rect.bottom + 8
    popup.classList.add('below')
  } else {
    popup.classList.remove('below')
  }
  popup.style.left = x + 'px'
  popup.style.top = y + 'px'

  try {
    const result = await translate(text)
    if (current !== item) return // уже выбрано другое слово
    item.translation = result
    popupText.textContent = result
    saveBtn.hidden = false
  } catch (err) {
    if (current !== item) return
    popupText.textContent = 'Не удалось перевести'
  }
}

// Находит слово под точкой касания (x, y в координатах страницы книги)
function wordRangeAt(doc, x, y) {
  let node = null
  let offset = 0

  if (doc.caretRangeFromPoint) {
    const r = doc.caretRangeFromPoint(x, y)
    if (!r) return null
    node = r.startContainer
    offset = r.startOffset
  } else if (doc.caretPositionFromPoint) {
    const p = doc.caretPositionFromPoint(x, y)
    if (!p) return null
    node = p.offsetNode
    offset = p.offset
  } else {
    return null
  }

  if (!node || node.nodeType !== 3) return null

  const text = node.textContent
  const isWordChar = (ch) => /[\p{L}\p{N}'’-]/u.test(ch)
  let start = offset
  let end = offset
  while (start > 0 && isWordChar(text[start - 1])) start--
  while (end < text.length && isWordChar(text[end])) end++
  if (start === end) return null

  const range = doc.createRange()
  range.setStart(node, start)
  range.setEnd(node, end)

  // проверяем, что нажали действительно на слово, а не рядом с ним
  const margin = 8
  const hit = [...range.getClientRects()].some(
    (r) =>
      x >= r.left - margin &&
      x <= r.right + margin &&
      y >= r.top - margin &&
      y <= r.bottom + margin
  )
  return hit ? range : null
}

function translateRange(contents, range) {
  const text = range
    .toString()
    .replace(/\s+/g, ' ')
    .replace(/^[\p{P}\s]+|[\p{P}\s]+$/gu, '')
  if (!text || text.length > 2000) return hidePopup()

  // это же слово уже показано, повторно не переводим
  if (current && current.text === text && !popup.hidden) return

  const context = getContext(range.startContainer, text)
  const rect = range.getBoundingClientRect()
  const frameRect = contents.window.frameElement.getBoundingClientRect()
  showTranslation(text, context, rect, frameRect)
}

// Выделение (мышью, или долгим нажатием и ручками на телефоне)
function handleSelection(contents) {
  const sel = contents.window.getSelection()
  if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return
  translateRange(contents, sel.getRangeAt(0))
}

// Нажатие (тап) на слово
function handleTap(contents, e) {
  const sel = contents.window.getSelection()
  if (sel && !sel.isCollapsed) return // выделение обрабатывает handleSelection
  if (e.target && e.target.closest && e.target.closest('a')) return

  const range = wordRangeAt(contents.document, e.clientX, e.clientY)
  if (!range) return hidePopup()
  translateRange(contents, range)
}

// ---------- Сохранение слов ----------
saveBtn.addEventListener('click', async () => {
  if (!current || !current.translation) return
  const textLower = current.text.toLowerCase()

  const exists = await db.words.where('textLower').equals(textLower).first()
  if (exists) {
    saveBtn.textContent = 'Уже сохранено'
    saveBtn.disabled = true
    return
  }

  await db.words.add({
    text: current.text,
    textLower,
    translation: current.translation,
    context: current.context,
    book: bookRec ? bookRec.title : '',
    learned: false,
    createdAt: Date.now(),
  })
  saveBtn.textContent = '✓ Сохранено'
  saveBtn.disabled = true
})

// ---------- Экран «Мои слова» ----------
const wordsPanel = document.getElementById('words-panel')
const wordsList = document.getElementById('words-list')
const searchInput = document.getElementById('words-search')
const bookSelect = document.getElementById('words-book')
const tabButtons = document.querySelectorAll('.tab')
const tabLearning = document.querySelector('.tab[data-tab="learning"]')
const tabLearned = document.querySelector('.tab[data-tab="learned"]')

function buildContext(context, text) {
  const ctx = document.createElement('div')
  ctx.className = 'word-context'

  const index = context.toLowerCase().indexOf(text.toLowerCase())
  if (index === -1) {
    ctx.textContent = context
    return ctx
  }

  const before = context.slice(0, index)
  const match = context.slice(index, index + text.length)
  const after = context.slice(index + text.length)

  const hl = document.createElement('span')
  hl.className = 'word-hl'
  hl.textContent = match

  ctx.append(before, hl, after)
  return ctx
}

async function renderWords() {
  const all = await db.words.orderBy('createdAt').reverse().toArray()

  // счётчики на вкладках
  const learnedCount = all.filter((w) => w.learned).length
  tabLearning.textContent = `Учу (${all.length - learnedCount})`
  tabLearned.textContent = `Выучено (${learnedCount})`

  // список книг для фильтра
  const books = [...new Set(all.map((w) => w.book).filter(Boolean))]
  const previous = bookSelect.value
  bookSelect.textContent = ''
  const allOption = document.createElement('option')
  allOption.value = ''
  allOption.textContent = 'Все книги'
  bookSelect.appendChild(allOption)
  for (const b of books) {
    const option = document.createElement('option')
    option.value = b
    option.textContent = b
    bookSelect.appendChild(option)
  }
  bookSelect.value = books.includes(previous) ? previous : ''

  // фильтрация: вкладка, книга, поиск
  const query = searchInput.value.trim().toLowerCase()
  const shown = all.filter((w) => {
    if (Boolean(w.learned) !== (currentTab === 'learned')) return false
    if (bookSelect.value && w.book !== bookSelect.value) return false
    if (
      query &&
      !(
        w.textLower.includes(query) ||
        w.translation.toLowerCase().includes(query)
      )
    ) {
      return false
    }
    return true
  })

  wordsList.textContent = ''

  if (shown.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent =
      all.length === 0 ? 'Пока ничего не сохранено' : 'Ничего не найдено'
    wordsList.appendChild(empty)
    return
  }

  for (const w of shown) {
    const item = document.createElement('div')
    item.className = 'word-item'

    // длинный текст (абзац или фраза) оформляется как пара «оригинал / перевод»
    if (w.text.length > 60) item.classList.add('long')

    const main = document.createElement('div')
    main.className = 'word-main'
    main.textContent = w.text

    const tr = document.createElement('div')
    tr.className = 'word-translation'
    tr.textContent = w.translation

    item.append(main, tr)

    if (w.context) {
      item.appendChild(buildContext(w.context, w.text))
    }

    const meta = document.createElement('div')
    meta.className = 'word-meta'

    const info = document.createElement('span')
    const date = new Date(w.createdAt).toLocaleDateString('ru-RU')
    info.textContent = (w.book ? w.book + ' · ' : '') + date

    const actions = document.createElement('div')
    actions.className = 'word-actions'

    const learnBtn = document.createElement('button')
    learnBtn.textContent = w.learned ? 'Вернуть в «Учу»' : 'Выучил'
    learnBtn.addEventListener('click', async () => {
      await db.words.update(w.id, { learned: !w.learned })
      renderWords()
    })

    const del = document.createElement('button')
    del.textContent = 'Удалить'
    del.addEventListener('click', async () => {
      await db.words.delete(w.id)
      const short = w.text.length > 30 ? w.text.slice(0, 30) + '…' : w.text
      showToast('Удалено: ' + short, 'Отменить', async () => {
        await db.words.put(w)
        renderWords()
      })
      renderWords()
    })

    actions.append(learnBtn, del)
    meta.append(info, actions)
    item.appendChild(meta)

    wordsList.appendChild(item)
  }
}

tabButtons.forEach((btn) => {
  btn.addEventListener('click', () => {
    currentTab = btn.dataset.tab
    tabButtons.forEach((b) => b.classList.toggle('active', b === btn))
    renderWords()
  })
})

searchInput.addEventListener('input', renderWords)
bookSelect.addEventListener('change', renderWords)

document.querySelectorAll('.words-open').forEach((btn) => {
  btn.addEventListener('click', async () => {
    hidePopup()
    await renderWords()
    wordsPanel.hidden = false
  })
})

document.getElementById('words-close').addEventListener('click', () => {
  wordsPanel.hidden = true
})

// ---------- Листание ----------
function goPrev() {
  hidePopup()
  if (rendition) rendition.prev()
}

function goNext() {
  hidePopup()
  if (rendition) rendition.next()
}

function handleKey(e) {
  if (readerEl.hidden || e.target === slider) return
  if (e.key === 'ArrowLeft') goPrev()
  if (e.key === 'ArrowRight') goNext()
}

document.getElementById('prev').addEventListener('click', goPrev)
document.getElementById('next').addEventListener('click', goNext)
document.addEventListener('keydown', handleKey)

document.addEventListener('mousedown', (e) => {
  if (!popup.contains(e.target)) hidePopup()
})

// ---------- Библиотека ----------
async function renderLibrary() {
  coverUrls.forEach((u) => URL.revokeObjectURL(u))
  coverUrls = []

  const books = await db.books.orderBy('openedAt').reverse().toArray()
  booksGrid.textContent = ''

  if (books.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'library-empty'
    empty.textContent = 'Библиотека пуста. Нажмите «Добавить книгу».'
    booksGrid.appendChild(empty)
    return
  }

  for (const rec of books) {
    const card = document.createElement('div')
    card.className = 'book-card'
    card.addEventListener('click', () => openBook(rec.id))

    let cover
    if (rec.cover) {
      cover = document.createElement('img')
      cover.className = 'book-cover'
      const url = URL.createObjectURL(rec.cover)
      coverUrls.push(url)
      cover.src = url
      cover.alt = rec.title
    } else {
      cover = document.createElement('div')
      cover.className = 'book-cover'
      cover.textContent = rec.title
      let hue = 0
      for (const ch of rec.title) hue = (hue * 31 + ch.charCodeAt(0)) % 360
      cover.style.background = `hsl(${hue}, 35%, 35%)`
      cover.style.color = '#fff'
    }

    const info = document.createElement('div')
    info.className = 'book-info'

    const title = document.createElement('div')
    title.className = 'book-title'
    title.textContent = rec.title

    const author = document.createElement('div')
    author.className = 'book-author'
    author.textContent = rec.author || ' '

    const percent = Math.min(100, Math.round(rec.percent || 0))
    const bar = document.createElement('div')
    bar.className = 'book-bar'
    const fill = document.createElement('div')
    fill.style.width = percent + '%'
    bar.appendChild(fill)

    const bottom = document.createElement('div')
    bottom.className = 'book-bottom'
    const pct = document.createElement('span')
    pct.textContent = percent + '%'
    const del = document.createElement('button')
    del.textContent = 'Удалить'
    del.addEventListener('click', async (e) => {
      e.stopPropagation()
      await db.books.delete(rec.id)
      const short = rec.title.length > 30 ? rec.title.slice(0, 30) + '…' : rec.title
      showToast('Удалена книга: ' + short, 'Отменить', async () => {
        await db.books.put(rec)
        renderLibrary()
      })
      renderLibrary()
    })
    bottom.append(pct, del)

    info.append(title, author, bar, bottom)
    card.append(cover, info)
    booksGrid.appendChild(card)
  }
}

async function urlToBlob(url) {
  const blob = await (await fetch(url)).blob()
  if (url.startsWith('blob:')) URL.revokeObjectURL(url)
  return blob
}

async function findCoverBlob(tmp) {
  // 1) обложка, объявленная в самой книге
  try {
    const url = await tmp.coverUrl()
    if (url) return await urlToBlob(url)
  } catch (err) {
    // идём дальше
  }

  // 2) запасной вариант: картинка, в названии которой есть «cover»
  try {
    const entries = Object.entries(tmp.packaging.manifest || {})
    const found = entries.find(
      ([id, item]) =>
        /^image\//.test(item.type || '') &&
        /cover/i.test(id + ' ' + (item.href || ''))
    )
    if (found) {
      const url = await tmp.archive.createUrl(tmp.resolve(found[1].href))
      if (url) return await urlToBlob(url)
    }
  } catch (err) {
    // без обложки покажем заглушку
  }

  return null
}

async function addBook(file) {
  let title = file.name.replace(/\.epub$/i, '')
  let author = ''
  let cover = null

  try {
    const tmp = ePub(await file.arrayBuffer())
    const meta = await tmp.loaded.metadata
    if (meta.title) title = meta.title
    if (meta.creator) author = meta.creator
    cover = await findCoverBlob(tmp)
    tmp.destroy()
  } catch (err) {
    showToast('Не удалось прочитать «' + file.name + '». Это точно EPUB?')
    return
  }

  const same = await db.books.where('title').equals(title).toArray()
  if (same.some((b) => b.file.size === file.size)) {
    showToast('Эта книга уже есть в библиотеке: ' + title)
    return
  }

  const now = Date.now()
  await db.books.add({
    title,
    author,
    cover,
    file,
    locations: null,
    cfi: null,
    percent: 0,
    addedAt: now,
    openedAt: now,
  })
}

const addFile = document.getElementById('add-file')
document.getElementById('add-btn').addEventListener('click', () => addFile.click())
addFile.addEventListener('change', async (e) => {
  const files = [...e.target.files]
  e.target.value = ''
  for (const file of files) await addBook(file)
  await renderLibrary()
})

// ---------- Чтение книги из библиотеки ----------
async function openBook(id) {
  const rec = await db.books.get(id)
  if (!rec) return

  const my = ++session
  bookRec = rec
  hidePopup()
  libraryEl.hidden = true
  readerEl.hidden = false
  readerTitle.textContent = rec.title
  slider.disabled = true
  slider.value = 0
  progressEl.textContent = 'Загрузка...'

  if (rendition) {
    rendition.destroy()
    rendition = null
  }

  book = ePub(await rec.file.arrayBuffer())
  if (my !== session) return

  rendition = book.renderTo('viewer', {
    width: '100%',
    height: '100%',
    spread: 'none',
  })

  registerReaderThemes()

  rendition.hooks.content.register((contents) => {
    const doc = contents.document
    let selTimer = null

    // выделение: мышью или долгим нажатием и ручками на телефоне
    doc.addEventListener('selectionchange', () => {
      clearTimeout(selTimer)
      selTimer = setTimeout(() => handleSelection(contents), 500)
    })

    // нажатие (тап) на слово
    doc.addEventListener('click', (e) => handleTap(contents, e))

    doc.addEventListener('keydown', handleKey)
  })

  rendition.on('relocated', onRelocated)
  rendition.display(rec.cfi || undefined)
  db.books.update(rec.id, { openedAt: Date.now() })

  await book.ready
  if (my !== session) return

  if (rec.locations) {
    book.locations.load(rec.locations)
  } else {
    progressEl.textContent = 'Считаю позиции (один раз для этой книги)...'
    await book.locations.generate(LOCATION_SIZE)
    if (my !== session) return
    await db.books.update(rec.id, { locations: book.locations.save() })
  }

  slider.min = 0
  slider.max = book.locations.total - 1
  slider.step = 1
  slider.disabled = false
  if (rendition.location) onRelocated(rendition.location)
}

async function backToLibrary() {
  hidePopup()
  clearTimeout(saveTimer)
  if (rendition && rendition.location) await saveNow(rendition.location)

  session++
  if (rendition) {
    rendition.destroy()
    rendition = null
  }
  if (book) {
    book.destroy()
    book = null
  }
  bookRec = null

  readerEl.hidden = true
  libraryEl.hidden = false
  await renderLibrary()
}

document.getElementById('back-btn').addEventListener('click', backToLibrary)

applyTheme()
renderLibrary()
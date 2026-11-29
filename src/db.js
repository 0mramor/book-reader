import Dexie from 'dexie'

export const db = new Dexie('reader')

db.version(1).stores({
  words: '++id, textLower, book, createdAt',
})

db.version(2).stores({
  words: '++id, textLower, book, createdAt',
  books: '++id, title, addedAt, openedAt',
})
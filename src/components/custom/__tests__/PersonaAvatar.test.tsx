import { describe, it, expect, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { PersonaAvatar } from '../PersonaAvatar'

afterEach(cleanup)

/**
 * The initials fallback reads data, so it meets real names: emoji-first,
 * CJK with no spaces, one letter, empty. Each case used to produce a broken
 * glyph (`�`) or an empty circle.
 */
describe('PersonaAvatar — initials fallback', () => {
  it('uses the first letter of each word', () => {
    render(<PersonaAvatar name="Aleksandra Wiśniewska-Kowalczyk" />)
    expect(screen.getByText('AW')).toBeTruthy()
  })

  it('keeps a two-letter name readable', () => {
    render(<PersonaAvatar name="Jo" />)
    expect(screen.getByText('J')).toBeTruthy()
  })

  it('does not split an emoji surrogate pair', () => {
    render(<PersonaAvatar name="🦊 Fox" />)
    // Emoji are skipped when the word has a letter; the half-surrogate "�"
    // must never appear.
    expect(screen.getByText('F')).toBeTruthy()
    expect(screen.queryByText(/�/)).toBeNull()
  })

  it('handles a name with no spaces', () => {
    render(<PersonaAvatar name="王秀英" />)
    expect(screen.getByText('王')).toBeTruthy()
  })

  it('falls back to a placeholder for an empty name', () => {
    render(<PersonaAvatar name="   " />)
    expect(screen.getByText('?')).toBeTruthy()
  })

  it('falls back to initials when the avatar image fails to load', () => {
    const { container } = render(
      <PersonaAvatar name="Đặng Thị Ngọc Hân" imageUrl="https://example.com/missing.png" />,
    )
    const img = container.querySelector('img')
    expect(img).not.toBeNull()
    fireEvent.error(img!)
    expect(container.querySelector('img')).toBeNull()
    expect(screen.getByText('ĐT')).toBeTruthy()
  })
})

import apiClient from './client';
import type { PersonalToken, PersonalTokenCreate, PersonalTokenCreated, PersonalTokenOptions } from '@oblimint/shared';

/** Personal access tokens (obp_…): the user's own (profile) and, for a platform admin, any user's. */
export const personalTokensApi = {
  async list(): Promise<PersonalToken[]> {
    return (await apiClient.get('/profile/personal-tokens')).data.data;
  },
  async options(): Promise<PersonalTokenOptions> {
    return (await apiClient.get('/profile/personal-tokens/options')).data.data;
  },
  /** Needs a fresh second factor: the api client prompts for it (401 twoFactorRequired) and resends. */
  async create(body: PersonalTokenCreate): Promise<PersonalTokenCreated> {
    return (await apiClient.post('/profile/personal-tokens', body)).data.data;
  },
  async revoke(id: number): Promise<PersonalToken> {
    return (await apiClient.delete(`/profile/personal-tokens/${id}`)).data.data;
  },
  async listForUser(userId: number): Promise<PersonalToken[]> {
    return (await apiClient.get(`/users/${userId}/personal-tokens`)).data.data;
  },
  async revokeForUser(userId: number, id: number): Promise<PersonalToken> {
    return (await apiClient.delete(`/users/${userId}/personal-tokens/${id}`)).data.data;
  },
};

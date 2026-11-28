import { AuthProvider, User } from '@prisma/client';
import { captureError, log } from '../config/observability';
import { UserRepository } from '../repositories/auth/user.repository';
import { TripRepository } from '../repositories/trip.repository';
import { NotFoundError, ValidationError } from '../types/errors';
import { AppleAuthClient, createAppleAuthClient } from './auth/appleAuthClient';

export interface ProfilePayload {
  name: string;
}

export interface ProfileResponse {
  id: string;
  name: string;
  email: string;
  provider: AuthProvider;
  createdAt: Date;
  stats: {
    totalTrips: number;
  };
}

export class ProfileService {
  constructor(
    private readonly userRepository: UserRepository = new UserRepository(),
    private readonly tripRepository: TripRepository = new TripRepository(),
    private readonly appleClient: AppleAuthClient = createAppleAuthClient(),
  ) {}

  async getProfile(userId: string): Promise<ProfileResponse> {
    const user = await this.userRepository.findById(userId);
    return this.buildResponse(this.ensureFound(user));
  }

  async updateProfile(userId: string, data: ProfilePayload): Promise<ProfileResponse> {
    this.validatePayload(data);

    const updated = await this.userRepository.update(userId, {
      name: data.name.trim(),
    });

    return this.buildResponse(updated);
  }

  async deleteAccount(userId: string): Promise<void> {
    const user = this.ensureFound(await this.userRepository.findById(userId));
    await this.revokeAppleAccess(user);
    await this.userRepository.delete(userId);
  }

  /**
   * A Apple exige revogar o acesso do app ao excluir uma conta que usou o login
   * com Apple. Uma falha da Apple não impede a exclusão: os dados do usuário
   * saem do nosso banco de qualquer forma, e o erro fica registrado.
   */
  private async revokeAppleAccess(user: User): Promise<void> {
    if (!user.appleRefreshToken) {
      return;
    }
    if (!this.appleClient.isConfigured()) {
      log('warn', 'Conta Apple excluída sem revogação: chave .p8 não configurada');
      return;
    }

    try {
      await this.appleClient.revokeRefreshToken(user.appleRefreshToken);
    } catch (error) {
      captureError(error, { context: 'ProfileService.revokeAppleAccess' });
    }
  }

  private validatePayload(data: ProfilePayload): void {
    if (!this.hasText(data.name)) {
      throw new ValidationError('Nome é obrigatório');
    }
  }

  private hasText(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
  }

  private ensureFound(user: User | null): User {
    if (!user) {
      throw new NotFoundError('Usuário não encontrado');
    }
    return user;
  }

  private async buildResponse(user: User): Promise<ProfileResponse> {
    const totalTrips = await this.tripRepository.countByUser(user.id);

    return {
      id: user.id,
      name: user.name,
      email: user.email,
      provider: user.provider,
      createdAt: user.createdAt,
      stats: { totalTrips },
    };
  }
}
